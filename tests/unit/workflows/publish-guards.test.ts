import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Tests .github/workflows/publish.yml (#196, #250): a pushed v*.*.* tag
// publishes, after approval in the `npm` environment, and a manual run never
// publishes. The test checks the triggers, the permissions and the job layout,
// and runs the real text of the two tag checks (the tagged commit is on main,
// the tag equals the package version) with bash the way GitHub does, against a
// local bare repository as origin. No network, no new dependency.

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PUBLISH_YML = readFileSync(`${root}.github/workflows/publish.yml`, 'utf8');

// ---------------------------------------------------------------------------
// A strict reader for the YAML subset that publish.yml uses for its steps.
// It throws on anything it does not understand, so a reshaped workflow fails
// the test with a message instead of being skipped.

interface Step {
  line: number;
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  shell?: string;
  run?: string;
  env?: Record<string, string>;
  keys: string[];
}

// A step key not listed here, anywhere in publish.yml (for example
// `timeout-minutes:`), fails this file on purpose. Add it to STEP_KEYS only
// after checking that it does not change how the guard steps run.
const STEP_KEYS = new Set(['name', 'id', 'uses', 'if', 'shell', 'env', 'with', 'run']);
const SCALAR_KEYS = ['name', 'id', 'uses', 'if', 'shell'] as const;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function plainScalar(value: string, where: string): string {
  if (
    value === '' ||
    /^['"{[&*!|>%@`]/.test(value) ||
    value.includes(' #') ||
    value.endsWith(':')
  ) {
    throw new Error(`${where}: unsupported YAML value "${value}" (only plain scalars are read)`);
  }
  return value;
}

function parseJobSteps(text: string, job: string): Step[] {
  const lines = text.split('\n');
  const fail = (i: number, why: string): never => {
    throw new Error(`publish.yml line ${i + 1}: ${why}: "${lines[i] ?? ''}"`);
  };
  const jobs = lines.indexOf('jobs:');
  if (jobs < 0) throw new Error('publish.yml: no top-level "jobs:" key');
  let start = -1;
  for (let i = jobs + 1; i < lines.length; i++) {
    if (lines[i] === `  ${job}:`) {
      start = i;
      break;
    }
  }
  if (start < 0) throw new Error(`publish.yml: no job "${job}" under jobs`);
  // The job ends at the next non-blank, non-comment line at indent 2 or less.
  // A comment line does not end it, at any indent.
  const isComment = (l: string) => l.trimStart().startsWith('#');
  let jobEnd = start + 1;
  while (jobEnd < lines.length) {
    const l = lines[jobEnd] ?? '';
    if (l.trim() !== '' && !isComment(l) && indentOf(l) <= 2) break;
    jobEnd++;
  }
  // `defaults:` (run: shell: or working-directory:) at workflow level or under
  // the job changes how GitHub runs a step that has no shell: key. The run
  // tests assume GitHub's own defaults, so refuse it.
  for (let d = 0; d < lines.length; d++) {
    if (/^defaults:/.test(lines[d] ?? '')) fail(d, 'workflow-level "defaults:" is not supported');
  }
  let runsOn = -1;
  let stepsAt = -1;
  for (let d = start + 1; d < jobEnd; d++) {
    const l = lines[d] ?? '';
    if (/^ {4}defaults:/.test(l)) fail(d, `"defaults:" under job "${job}" is not supported`);
    if (/^ {4}runs-on:/.test(l)) {
      if (runsOn >= 0) fail(d, 'duplicate "runs-on:"');
      runsOn = d;
    }
    if (l === '    steps:' && stepsAt < 0) stepsAt = d;
  }
  // On a Windows or macOS runner a step with no shell: key does not run as
  // `bash -e`, so the run tests would assume the wrong shell.
  if (runsOn < 0) throw new Error(`publish.yml: job "${job}" has no "    runs-on:" key`);
  if (!/^ {4}runs-on: ubuntu-\S+$/.test(lines[runsOn] ?? '')) {
    fail(runsOn, `job "${job}" must run on an ubuntu- runner`);
  }
  if (stepsAt < 0) throw new Error(`publish.yml: job "${job}" has no "    steps:" key`);
  let i = stepsAt;

  const steps: Step[] = [];
  let step: Step | undefined;
  i++;
  while (i < jobEnd) {
    let l = lines[i] ?? '';
    if (l.includes('\t')) fail(i, 'tab character');
    if (l.trim() === '' || (isComment(l) && indentOf(l) < 8)) {
      i++;
      continue;
    }
    const indent = indentOf(l);
    if (indent < 6) break; // end of the steps list
    if (indent === 6) {
      if (!l.startsWith('      - ')) fail(i, 'expected a step item "- key: value"');
      step = { line: i + 1, keys: [] };
      steps.push(step);
      l = `        ${l.slice(8)}`;
    } else if (indent !== 8 || step === undefined) {
      fail(i, 'unexpected indentation in the steps list');
    }
    const current = step as Step;
    const m = /^ {8}([a-z-]+):(?: (.*))?$/.exec(l);
    if (!m) fail(i, 'expected "key: value" at 8 spaces');
    const key = (m as RegExpExecArray)[1] as string;
    const value = ((m as RegExpExecArray)[2] ?? '').trimEnd();
    if (!STEP_KEYS.has(key)) fail(i, `unknown step key "${key}"`);
    if (current.keys.includes(key)) fail(i, `duplicate step key "${key}"`);
    current.keys.push(key);
    i++;

    if (key === 'env' || key === 'with') {
      if (value !== '') fail(i - 1, `"${key}:" must be a block mapping`);
      const map: Record<string, string> = {};
      while (i < lines.length) {
        const e = lines[i] ?? '';
        if (e.trim() !== '' && indentOf(e) <= 8) break;
        if (e.trim() !== '' && key === 'env') {
          const em = /^ {10}([A-Za-z_][A-Za-z0-9_]*): (.+)$/.exec(e);
          if (!em) fail(i, 'expected "NAME: value" at 10 spaces in env');
          const [, name, raw] = em as RegExpExecArray;
          map[name as string] = plainScalar((raw as string).trimEnd(), `publish.yml line ${i + 1}`);
        }
        i++;
      }
      if (key === 'env') current.env = map;
      continue;
    }

    if (key === 'run') {
      if (value === '|') {
        const body: string[] = [];
        while (i < lines.length) {
          const b = lines[i] ?? '';
          if (b.trim() !== '' && indentOf(b) <= 8) break;
          body.push(b);
          i++;
        }
        while (body.length > 0 && (body[body.length - 1] ?? '').trim() === '') body.pop();
        const first = body.find((b) => b.trim() !== '');
        if (first === undefined) fail(i - 1, 'empty run block');
        const n = indentOf(first as string);
        current.run = `${body
          .map((b) => {
            if (b.trim() === '') return '';
            if (indentOf(b) < n)
              throw new Error(
                `publish.yml: run block of the step at line ${current.line} is under-indented`
              );
            return b.slice(n);
          })
          .join('\n')}\n`;
      } else if (/^[|>]/.test(value)) {
        fail(i - 1, `unsupported block style "${value}" (only "run: |" is read)`);
      } else {
        current.run = plainScalar(value, `publish.yml line ${i}`);
      }
      continue;
    }

    const scalar = plainScalar(value, `publish.yml line ${i}`);
    for (const k of SCALAR_KEYS) if (k === key) current[k] = scalar;
  }
  if (steps.length === 0) throw new Error(`publish.yml: job "${job}" has no steps`);
  return steps;
}

function stepKey(s: Step): string {
  return s.id ?? s.name ?? s.uses ?? `line ${s.line}`;
}

function findStep(steps: Step[], key: string): Step {
  const found = steps.filter((s) => s.id === key || (s.id === undefined && s.name === key));
  if (found.length !== 1) {
    throw new Error(
      `publish.yml: expected one step "${key}", found ${found.length} (steps: ${steps.map(stepKey).join(', ')})`
    );
  }
  return found[0] as Step;
}

// A top-level block (for example `on:`) as its lines without comments: the key
// line and every following line that is indented, up to the next top-level key.
function topLevelBlock(text: string, key: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf(`${key}:`);
  if (start < 0) throw new Error(`publish.yml: no top-level "${key}:" key`);
  const block = [lines[start] as string];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (indentOf(l) === 0) break;
    block.push(l.trimEnd());
  }
  return block;
}

// The names of the jobs under `jobs:`, in file order.
function jobNames(text: string): string[] {
  const lines = text.split('\n');
  const jobs = lines.indexOf('jobs:');
  if (jobs < 0) throw new Error('publish.yml: no top-level "jobs:" key');
  const names: string[] = [];
  for (let i = jobs + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l.trim() !== '' && !l.trimStart().startsWith('#') && indentOf(l) === 0) break;
    const m = /^ {2}([a-z-]+):$/.exec(l);
    if (m) names.push(m[1] as string);
  }
  return names;
}

// A job's own keys (the lines at indent 4 or more before `    steps:`, or the
// whole job if it has no steps), without comments.
function jobHeader(text: string, job: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  if (start < 0) throw new Error(`publish.yml: no job "${job}"`);
  const header: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (indentOf(l) <= 2 || l === '    steps:') break;
    header.push(l.trimEnd());
  }
  return header;
}

// The whole text of a job, comments included, up to the next job.
function jobText(text: string, job: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  if (start < 0) throw new Error(`publish.yml: no job "${job}"`);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l.trim() !== '' && !l.trimStart().startsWith('#') && indentOf(l) <= 2) break;
    out.push(l);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// The jobs, the steps under test and their exact conditions.

const PUSH_ONLY = "github.event_name == 'push'";
const NOT_DELETED = 'github.event.deleted != true';
const PUBLISH_JOB_IF = `github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && ${NOT_DELETED}`;
const PUBLISHED_FALSE = "steps.version-check.outputs.published == 'false'";

const buildSteps = parseJobSteps(PUBLISH_YML, 'build');
const publishSteps = parseJobSteps(PUBLISH_YML, 'publish');
const onMainCheck = findStep(buildSteps, 'Check that the tagged commit is on main');
const tagVersionCheck = findStep(buildSteps, 'Check that the tag equals the package version');

describe('publish.yml: triggers and permissions (#250)', () => {
  it('runs on a pushed v*.*.* tag and by hand, never on a branch push', () => {
    expect(topLevelBlock(PUBLISH_YML, 'on')).toEqual([
      'on:',
      '  push:',
      "    tags: ['v*.*.*']",
      '  workflow_dispatch:',
    ]);
    expect(PUBLISH_YML).not.toMatch(/^\s*branches:/m);
  });

  it('has no ${{ }} expression in the run text of any step', () => {
    const all = [...buildSteps, ...publishSteps];
    const runs = all.filter((s) => s.run !== undefined);
    expect(runs.length).toBeGreaterThanOrEqual(12);
    for (const s of runs) expect(s.run, `${stepKey(s)} (line ${s.line})`).not.toContain('${{');
    // Every run: key in the file belongs to a step the reader parsed.
    expect(PUBLISH_YML.match(/^ {8}run: /gm)).toHaveLength(runs.length);
  });

  it('gives the workflow read-only access by default', () => {
    expect(topLevelBlock(PUBLISH_YML, 'permissions')).toEqual(['permissions:', '  contents: read']);
  });

  it('has the jobs ci, secret-scan, build and publish', () => {
    expect(jobNames(PUBLISH_YML)).toEqual(['ci', 'secret-scan', 'build', 'publish']);
    expect(jobHeader(PUBLISH_YML, 'ci')).toEqual([
      `    if: ${NOT_DELETED}`,
      '    uses: ./.github/workflows/ci.yml',
    ]);
    expect(jobHeader(PUBLISH_YML, 'secret-scan')).toEqual([
      `    if: ${NOT_DELETED}`,
      '    uses: ./.github/workflows/secret-scan.yml',
      '    permissions:',
      '      contents: read',
    ]);
  });

  it('skips every job for the push event of a deleted tag', () => {
    for (const job of ['ci', 'secret-scan', 'build']) {
      expect(jobHeader(PUBLISH_YML, job), job).toContain(`    if: ${NOT_DELETED}`);
    }
    // publish also needs build, so it is skipped when build is skipped.
    expect(jobHeader(PUBLISH_YML, 'publish')).toContain(`    if: ${PUBLISH_JOB_IF}`);
    expect(PUBLISH_YML.match(/^ {4}if: /gm)).toHaveLength(4);
  });

  it('grants id-token and the npm environment only to the publish job', () => {
    for (const job of ['ci', 'secret-scan', 'build']) {
      const header = jobHeader(PUBLISH_YML, job).join('\n');
      expect(header, job).not.toContain('id-token');
      expect(header, job).not.toContain('environment');
      expect(header, job).not.toContain('write');
    }
    expect(PUBLISH_YML.match(/^\s*id-token:/gm)).toHaveLength(1);
    expect(PUBLISH_YML.match(/^\s*environment:/gm)).toHaveLength(1);
    expect(PUBLISH_YML).not.toMatch(/contents: write/);
  });
});

describe('ci.yml and secret-scan.yml: run for pushes to main and development (#250)', () => {
  // publish.yml no longer runs on a push to main, so these two workflows must
  // run for it themselves.
  for (const file of ['ci.yml', 'secret-scan.yml']) {
    it(file, () => {
      const text = readFileSync(`${root}.github/workflows/${file}`, 'utf8');
      const on = topLevelBlock(text, 'on');
      const push = on.indexOf('  push:');
      expect(push, file).toBeGreaterThan(0);
      expect(on[push + 1], file).toBe('    branches: [main, development]');
      expect(on, file).toContain('  workflow_call:');
    });
  }
});

describe('publish.yml: the publish job (#250)', () => {
  const header = jobHeader(PUBLISH_YML, 'publish');

  it('runs only for a pushed tag, after ci, the secret scan and the build checks', () => {
    expect(header).toContain('    needs: [ci, secret-scan, build]');
    expect(header).toContain(`    if: ${PUBLISH_JOB_IF}`);
    expect(header).toContain('    runs-on: ubuntu-latest');
  });

  it('waits for approval in the npm environment', () => {
    const at = header.indexOf('    environment:');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(header[at + 1]).toBe('      name: npm');
  });

  it('has read access and an OIDC token, nothing else', () => {
    const at = header.indexOf('    permissions:');
    expect(header.slice(at, at + 3)).toEqual([
      '    permissions:',
      '      contents: read',
      '      id-token: write',
    ]);
    expect(header[at + 3] ?? '').not.toMatch(/^ {6}\S/);
  });

  it('keeps one publish job at a time', () => {
    const at = header.indexOf('    concurrency:');
    expect(header.slice(at, at + 3)).toEqual([
      '    concurrency:',
      '      group: npm-publish',
      '      cancel-in-progress: false',
    ]);
  });

  it('publishes with provenance on Node 24, without registry-url', () => {
    const node = publishSteps.find((s) => s.uses === 'actions/setup-node@v4');
    expect(node).toBeDefined();
    expect(jobText(PUBLISH_YML, 'publish')).toMatch(/node-version: 24\.x/);
    expect(PUBLISH_YML).not.toMatch(/^\s*registry-url:/m);
    const publish = findStep(publishSteps, 'Publish to npm');
    expect(publish.run).toBe('npm publish --access public --provenance');
    expect(publish.if).toBe(PUBLISHED_FALSE);
    expect(findStep(publishSteps, 'Verify publish').if).toBe(PUBLISHED_FALSE);
  });

  it('skips with a notice when the version is already on npm', () => {
    const check = findStep(publishSteps, 'version-check');
    expect(check.run).toContain('published=true');
    expect(check.run).toContain('::notice::');
    expect(check.run).toContain('GITHUB_STEP_SUMMARY');
    expect(check.run).not.toMatch(/exit 1/);
    const order = publishSteps.map(stepKey);
    expect(order.indexOf('Publish to npm')).toBe(order.indexOf('version-check') + 1);
    expect(order.indexOf('Verify publish')).toBe(order.indexOf('Publish to npm') + 1);
  });

  it('has no tag-creating steps any more', () => {
    expect(PUBLISH_YML).not.toMatch(/git push/);
    expect(PUBLISH_YML).not.toMatch(/git tag/);
  });
});

describe('publish.yml: the build job (#250)', () => {
  it('never publishes: it checks the package with npm pack --dry-run', () => {
    expect(jobText(PUBLISH_YML, 'build')).not.toMatch(/npm publish/);
    expect(findStep(buildSteps, 'Check the package contents').run).toBe('npm pack --dry-run');
    expect(PUBLISH_YML.match(/npm publish /g)).toHaveLength(1);
  });

  it('runs both tag checks only for a push, with shell: bash and no env', () => {
    for (const s of [onMainCheck, tagVersionCheck]) {
      expect(s.if, stepKey(s)).toBe(PUSH_ONLY);
      expect(s.shell, stepKey(s)).toBe('bash');
      expect(s.env, stepKey(s)).toBeUndefined();
    }
  });

  it('checks out the full history and runs the tag checks before install, tests and build', () => {
    const checkout = buildSteps[0] as Step;
    expect(checkout.uses).toBe('actions/checkout@v4');
    expect(jobText(PUBLISH_YML, 'build')).toMatch(/fetch-depth: 0/);
    const order = buildSteps.map(stepKey);
    const install = order.indexOf('Install dependencies');
    expect(order.indexOf(stepKey(onMainCheck))).toBe(1);
    expect(order.indexOf(stepKey(tagVersionCheck))).toBeLessThan(install);
    for (const later of ['Type check', 'Lint', 'Test', 'Build', 'Check the package contents']) {
      expect(order.indexOf(later), later).toBeGreaterThan(install);
    }
  });
});

describe('publish.yml step reader: fails loudly on a reshaped workflow', () => {
  const sample = (body: string) =>
    `name: x\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n${body}`;
  const good =
    "      - name: Check\n        id: tip-check\n        if: a == 'b'\n        run: |\n          echo hi\n\n          echo there\n";

  it('reads a well-formed step', () => {
    const [s] = parseJobSteps(sample(good), 'publish');
    expect(s).toMatchObject({
      name: 'Check',
      id: 'tip-check',
      if: "a == 'b'",
      run: 'echo hi\n\necho there\n',
    });
  });

  it('throws when the step id is renamed', () => {
    const parsed = parseJobSteps(
      sample(good.replace('id: tip-check', 'id: tip-check-2')),
      'publish'
    );
    expect(() => findStep(parsed, 'tip-check')).toThrow(/expected one step "tip-check", found 0/);
  });

  it('throws on a folded or chomped run block', () => {
    expect(() => parseJobSteps(sample(good.replace('run: |', 'run: >')), 'publish')).toThrow(
      /unsupported block style/
    );
    expect(() => parseJobSteps(sample(good.replace('run: |', 'run: |-')), 'publish')).toThrow(
      /unsupported block style/
    );
  });

  it('throws on an unknown key, a quoted value and an unexpected indent', () => {
    expect(() => parseJobSteps(sample(`${good}        timeout-minutes: 5\n`), 'publish')).toThrow(
      /unknown step key/
    );
    expect(() =>
      parseJobSteps(sample(good.replace("if: a == 'b'", `if: "a == 'b'"`)), 'publish')
    ).toThrow(/unsupported YAML value/);
    expect(() =>
      parseJobSteps(sample(good.replace('        id:', '         id:')), 'publish')
    ).toThrow(/unexpected indentation/);
  });

  it('throws on workflow-level defaults:', () => {
    const yml = `defaults:\n  run:\n    shell: sh\n${sample(good)}`;
    expect(() => parseJobSteps(yml, 'publish')).toThrow(
      /line 1: workflow-level "defaults:" is not supported/
    );
  });

  it('throws on defaults: under the job', () => {
    const yml = sample(good).replace(
      '    steps:\n',
      '    defaults:\n      run:\n        working-directory: sub\n    steps:\n'
    );
    expect(() => parseJobSteps(yml, 'publish')).toThrow(
      /line 5: "defaults:" under job "publish" is not supported/
    );
  });

  it('throws when the job does not run on an ubuntu- runner', () => {
    const yml = sample(good).replace('runs-on: ubuntu-latest', 'runs-on: windows-latest');
    expect(() => parseJobSteps(yml, 'publish')).toThrow(
      /line 4: job "publish" must run on an ubuntu- runner/
    );
    const none = sample(good).replace('    runs-on: ubuntu-latest\n', '');
    expect(() => parseJobSteps(none, 'publish')).toThrow(/no " {4}runs-on:" key/);
  });

  it('reads past comment lines at any indent inside the job', () => {
    const yml = sample(`# top comment\n  # job comment\n    # steps comment\n${good}`).replace(
      '    steps:\n',
      '# before steps\n    steps:\n'
    );
    const [s] = parseJobSteps(yml, 'publish');
    expect(s).toMatchObject({ id: 'tip-check', run: 'echo hi\n\necho there\n' });
  });

  it('throws when the job or its steps are missing', () => {
    expect(() => parseJobSteps(sample(good), 'release')).toThrow(/no job "release"/);
    expect(() =>
      parseJobSteps('jobs:\n  publish:\n    runs-on: ubuntu-latest\n', 'publish')
    ).toThrow(/no " {4}steps:" key/);
  });
});

// ---------------------------------------------------------------------------
// Running the run text against a local bare repository.

const missingTools = ['git', 'bash', 'node'].filter(
  (tool) => spawnSync(tool, ['--version']).status !== 0
);
if (missingTools.length > 0 && process.env.CI) {
  throw new Error(
    `publish.yml guard tests need ${missingTools.join(' and ')} on PATH; they are never skipped on CI`
  );
}
if (missingTools.length > 0) {
  console.warn(
    `Skipping the publish.yml guard run tests: ${missingTools.join(' and ')} not found on PATH.`
  );
}
const describeRun = missingTools.length > 0 ? describe.skip : describe;

const VERSION = '1.2.3';
const TAG = `v${VERSION}`;
const TAG_REF = `refs/tags/${TAG}`;

interface StepResult {
  status: number | null;
  log: string;
}

describeRun('publish.yml tag checks: run against a local origin (#250)', () => {
  const tempDirs: string[] = [];
  let template = '';
  let OLD = '';
  let TIP = '';
  let DECOY = '';

  const gitEnv = (home: string): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH ?? '',
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  });

  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', args, { cwd, env: gitEnv(cwd), encoding: 'utf8' });
    if (r.status !== 0)
      throw new Error(`git ${args.join(' ')} failed (${String(r.status)}): ${r.stderr}`);
    return r.stdout.trim();
  };

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-guards-'));
    tempDirs.push(dir);
    return dir;
  };

  // origin has main at TIP, with OLD as its parent. DECOY is a commit on
  // OLD that is not on main.
  beforeAll(() => {
    template = tempDir();
    const origin = join(template, 'origin.git');
    const work = join(template, 'work');
    git(template, 'init', '-q', '--bare', origin);
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(template, 'init', '-q', work);
    git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(work, 'remote', 'add', 'origin', origin);
    git(work, 'commit', '-q', '--allow-empty', '-m', 'one');
    OLD = git(work, 'rev-parse', 'HEAD');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'two');
    TIP = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '-q', 'origin', 'main');
    DECOY = git(work, 'commit-tree', '-p', OLD, '-m', 'decoy', `${OLD}^{tree}`);
  });

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  // A fresh copy of the template repositories for one test. The work
  // repository has no remote-tracking refs, as after a shallow checkout.
  const repo = () => {
    const dir = tempDir();
    cpSync(template, dir, { recursive: true });
    const work = join(dir, 'work');
    const origin = join(dir, 'origin.git');
    git(work, 'remote', 'set-url', 'origin', origin);
    git(work, 'update-ref', '-d', 'refs/remotes/origin/main');
    return {
      dir,
      work,
      git: (...args: string[]) => git(work, ...args),
      deleteMain: () => git(origin, 'update-ref', '-d', 'refs/heads/main'),
    };
  };

  // Runs a step's run text as GitHub does for `shell: bash`: written to a file
  // and passed to `bash --noprofile --norc -eo pipefail {0}`, with the
  // GITHUB_REF and GITHUB_REF_NAME of a tag push.
  const runStep = (step: Step, work: string, ref: string): StepResult => {
    if (step.shell !== 'bash') throw new Error(`step ${stepKey(step)}: expected shell: bash`);
    if (step.run === undefined) throw new Error(`step ${stepKey(step)} has no run text`);
    const dir = tempDir();
    const script = join(dir, 'step.sh');
    writeFileSync(script, step.run);
    const env: NodeJS.ProcessEnv = {
      ...gitEnv(dir),
      GITHUB_REF: ref,
      GITHUB_REF_NAME: ref.replace(/^refs\/(tags|heads)\//, ''),
    };
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: work,
      env,
      encoding: 'utf8',
    });
    return { status: r.status, log: `${r.stdout}${r.stderr}` };
  };

  const notOnMain = (sha: string) =>
    `::error::${TAG} (${sha}) is not on main. Only tags on main are published.`;
  const onMain = (sha: string) => `${TAG} (${sha}) is on main.`;

  describe('Check that the tagged commit is on main', () => {
    it('passes a tag on the tip of main', () => {
      const r = repo();
      r.git('tag', TAG, TIP);
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status, res.log).toBe(0);
      expect(res.log).toContain(onMain(TIP));
    });

    it('passes a tag on an older commit of main', () => {
      const r = repo();
      r.git('tag', TAG, OLD);
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status, res.log).toBe(0);
      expect(res.log).toContain(onMain(OLD));
    });

    it('resolves an annotated tag to its commit', () => {
      const r = repo();
      r.git('tag', '-a', TAG, '-m', 'annotated', TIP);
      expect(r.git('rev-parse', TAG_REF)).not.toBe(TIP);
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status, res.log).toBe(0);
      expect(res.log).toContain(onMain(TIP));
    });

    it('fails a tag on a commit that is not on main', () => {
      const r = repo();
      r.git('tag', TAG, DECOY);
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status).toBe(1);
      expect(res.log).toContain(notOnMain(DECOY));
    });

    it('fails a tag that is not on main even when a decoy branch ends in heads/main', () => {
      const r = repo();
      r.git('push', '-q', 'origin', `${DECOY}:refs/heads/foo/refs/heads/main`);
      r.git('tag', TAG, DECOY);
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status).toBe(1);
      expect(res.log).toContain(notOnMain(DECOY));
    });

    it('fails when origin has no main (the fetch fails)', () => {
      const r = repo();
      r.git('tag', TAG, TIP);
      r.deleteMain();
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status).not.toBe(0);
      expect(res.log).not.toContain(onMain(TIP));
    });

    it('fails when the tag does not exist locally', () => {
      const r = repo();
      const res = runStep(onMainCheck, r.work, TAG_REF);
      expect(res.status).not.toBe(0);
      expect(res.log).not.toContain('is on main');
    });
  });

  describe('Check that the tag equals the package version', () => {
    const withVersion = (version: string) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }));
      return dir;
    };

    it('passes when the tag is v + the package.json version', () => {
      const res = runStep(tagVersionCheck, withVersion(VERSION), TAG_REF);
      expect(res.status, res.log).toBe(0);
      expect(res.log).toContain(`Tag ${TAG} matches the package.json version ${VERSION}.`);
    });

    it('fails when the versions differ', () => {
      const res = runStep(tagVersionCheck, withVersion('1.2.4'), TAG_REF);
      expect(res.status).toBe(1);
      expect(res.log).toContain(
        `::error::Tag ${TAG} does not match the package.json version 1.2.4. The tag must be v1.2.4.`
      );
    });

    it('fails when the tag has a suffix the version does not have', () => {
      const res = runStep(tagVersionCheck, withVersion(VERSION), `${TAG_REF}-rc.1`);
      expect(res.status).toBe(1);
      expect(res.log).toContain(`::error::Tag ${TAG}-rc.1 does not match`);
    });

    it('fails when the tag has no leading v', () => {
      const res = runStep(tagVersionCheck, withVersion(VERSION), `refs/tags/${VERSION}`);
      expect(res.status).toBe(1);
      expect(res.log).toContain(`::error::Tag ${VERSION} does not match`);
    });
  });
});
