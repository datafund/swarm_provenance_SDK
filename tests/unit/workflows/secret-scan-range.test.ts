import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs the real "Scan new commits" step of .github/workflows/secret-scan.yml
// against a local origin, with gitleaks replaced by a stub that fails when the
// scanned range contains a marker. A force push to the default branch must scan
// every commit not already scanned on development, including commits that
// exist only on another, unscanned branch.

const root = fileURLToPath(new URL('../../../', import.meta.url));
const WORKFLOW = readFileSync(`${root}.github/workflows/secret-scan.yml`, 'utf8');
const MARKER = 'DUMMY_MARKER_NOT_A_SECRET';

function scanStepRun(text: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf('      - name: Scan new commits');
  if (start < 0) throw new Error('secret-scan.yml: no "Scan new commits" step');
  const run = lines.indexOf('        run: |', start);
  if (run < 0) throw new Error('secret-scan.yml: "Scan new commits" has no "run: |" block');
  const body: string[] = [];
  for (let i = run + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l.trim() !== '' && l.length - l.trimStart().length <= 8) break;
    body.push(l.slice(10));
  }
  return `${body.join('\n')}\n`;
}

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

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

const missingTools = ['git', 'bash'].filter((tool) => spawnSync(tool, ['--version']).status !== 0);
if (missingTools.length > 0 && process.env.CI) {
  throw new Error(`secret-scan range tests need ${missingTools.join(' and ')} on PATH`);
}
const describeRun = missingTools.length > 0 ? describe.skip : describe;

describeRun('secret-scan.yml: force push to the default branch', () => {
  it('scans a commit that exists only on an unscanned side branch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-scan-'));
    tempDirs.push(dir);
    const origin = join(dir, 'origin.git');
    const work = join(dir, 'work');
    git(dir, 'init', '-q', '--bare', origin);
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(dir, 'init', '-q', work);
    git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(work, 'remote', 'add', 'origin', origin);
    git(work, 'commit', '-q', '--allow-empty', '-m', 'A');
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/development');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'B');
    const before = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '-q', 'origin', 'main');
    // Side branch foo: A then S, which adds the marker; pushed, never scanned
    git(work, 'checkout', '-q', '-b', 'foo', 'HEAD~1');
    writeFileSync(join(work, 'leak.txt'), `${MARKER}\n`);
    git(work, 'add', 'leak.txt');
    git(work, 'commit', '-q', '-m', 'S');
    git(work, 'push', '-q', 'origin', 'foo');
    // main force-pushed onto foo's work plus one new commit
    git(work, 'commit', '-q', '--allow-empty', '-m', 'C2');
    const sha = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/main');

    const checkout = join(dir, 'checkout');
    git(dir, 'clone', '-q', origin, checkout);
    git(checkout, 'checkout', '-q', sha);

    const runnerTemp = join(dir, 'runner');
    git(dir, 'init', '-q', runnerTemp);
    // gitleaks stub: exit 1 when the range given in --log-opts contains the marker
    writeFileSync(
      join(runnerTemp, 'gitleaks'),
      [
        '#!/usr/bin/env bash',
        'for a in "$@"; do case "$a" in --log-opts=*) opts="${a#--log-opts=}";; esac; done',
        `if git log -p $opts | grep -q ${MARKER}; then echo "stub: marker found"; exit 1; fi`,
        'echo "stub: no marker"',
      ].join('\n')
    );
    chmodSync(join(runnerTemp, 'gitleaks'), 0o755);
    const script = join(dir, 'step.sh');
    writeFileSync(script, scanStepRun(WORKFLOW));

    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: checkout,
      env: {
        ...gitEnv(dir),
        RUNNER_TEMP: runnerTemp,
        EVENT: 'push',
        PR_BASE: '',
        PR_HEAD: '',
        PUSH_BEFORE: before,
        SHA: sha,
        REF_NAME: 'main',
        DEFAULT_BRANCH: 'main',
      },
      encoding: 'utf8',
    });
    const log = `${r.stdout}${r.stderr}`;
    expect(log).toContain('Scanning 2 commit(s)');
    expect(log).toContain('stub: marker found');
    expect(r.status).toBe(1);
  });
});

// publish.yml calls secret-scan.yml for a pushed release tag (#250). A new tag
// has no "before" commit, so the scan covers the commits that are not on the
// default branch. A tag on main has none, and its commits were scanned when
// they were pushed to main.
describeRun('secret-scan.yml: release tag push (#250)', () => {
  const ZERO = '0000000000000000000000000000000000000000';

  const runTagScan = (onMain: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-scan-tag-'));
    tempDirs.push(dir);
    const origin = join(dir, 'origin.git');
    const work = join(dir, 'work');
    git(dir, 'init', '-q', '--bare', origin);
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(dir, 'init', '-q', work);
    git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(work, 'remote', 'add', 'origin', origin);
    git(work, 'commit', '-q', '--allow-empty', '-m', 'A');
    git(work, 'push', '-q', 'origin', 'main');
    if (!onMain) {
      // A commit that is only on the tag, with the marker
      writeFileSync(join(work, 'leak.txt'), `${MARKER}\n`);
      git(work, 'add', 'leak.txt');
      git(work, 'commit', '-q', '-m', 'S');
    }
    const sha = git(work, 'rev-parse', 'HEAD');
    git(work, 'tag', 'v1.2.3', sha);
    git(work, 'push', '-q', 'origin', 'v1.2.3');

    const checkout = join(dir, 'checkout');
    git(dir, 'clone', '-q', origin, checkout);
    git(checkout, 'checkout', '-q', sha);

    const runnerTemp = join(dir, 'runner');
    git(dir, 'init', '-q', runnerTemp);
    writeFileSync(
      join(runnerTemp, 'gitleaks'),
      [
        '#!/usr/bin/env bash',
        'for a in "$@"; do case "$a" in --log-opts=*) opts="${a#--log-opts=}";; esac; done',
        `if git log -p $opts | grep -q ${MARKER}; then echo "stub: marker found"; exit 1; fi`,
        'echo "stub: no marker"',
      ].join('\n')
    );
    chmodSync(join(runnerTemp, 'gitleaks'), 0o755);
    const script = join(dir, 'step.sh');
    writeFileSync(script, scanStepRun(WORKFLOW));

    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: checkout,
      env: {
        ...gitEnv(dir),
        RUNNER_TEMP: runnerTemp,
        EVENT: 'push',
        PR_BASE: '',
        PR_HEAD: '',
        PUSH_BEFORE: ZERO,
        SHA: sha,
        REF_NAME: 'v1.2.3',
        DEFAULT_BRANCH: 'main',
      },
      encoding: 'utf8',
    });
    return { status: r.status, log: `${r.stdout}${r.stderr}` };
  };

  it('passes a tag on main with no commits to scan', () => {
    const r = runTagScan(true);
    expect(r.log).toContain('Scanning 0 commit(s)');
    expect(r.log).toContain('stub: no marker');
    expect(r.status).toBe(0);
  });

  it('scans the commits of a tag that is not on main', () => {
    const r = runTagScan(false);
    expect(r.log).toContain('Scanning 1 commit(s)');
    expect(r.log).toContain('stub: marker found');
    expect(r.status).toBe(1);
  });
});
