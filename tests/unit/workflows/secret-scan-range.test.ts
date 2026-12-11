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
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${String(r.status)}): ${r.stderr}`);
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
      ].join('\n'),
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
        REF_TYPE: 'branch',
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
// has no "before" commit. The scan covers the commits since the previous
// v*.*.* tag reachable from the tagged commit, or the whole history when there
// is no previous tag.
describeRun('secret-scan.yml: release tag push (#250)', () => {
  const ZERO = '0000000000000000000000000000000000000000';

  // Each entry is one commit on main: `leak` adds the marker, `tag` tags the
  // commit. The last commit gets v1.2.3. With `offMain`, the last commit is
  // pushed only as the tag, not to main.
  // `files` adds files to the commit, for example a .gitleaksignore, and
  // `remove` deletes files.
  interface Commit {
    leak?: boolean;
    tag?: string;
    files?: Record<string, string>;
    remove?: string[];
  }

  // A rules file that contains this token allowlists the marker in the stub.
  const ALLOW = 'ALLOW_THE_DUMMY';

  const runTagScan = (commits: Commit[], offMain = false) => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-scan-tag-'));
    tempDirs.push(dir);
    const origin = join(dir, 'origin.git');
    const work = join(dir, 'work');
    git(dir, 'init', '-q', '--bare', origin);
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(dir, 'init', '-q', work);
    git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(work, 'remote', 'add', 'origin', origin);
    commits.forEach((c, n) => {
      if (offMain && n === commits.length - 1) git(work, 'push', '-q', 'origin', 'main');
      const files: Record<string, string> = { ...(c.files ?? {}) };
      if (c.leak) files[`leak${n}.txt`] = `${MARKER}\n`;
      for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(work, name), text);
        git(work, 'add', name);
      }
      for (const name of c.remove ?? []) git(work, 'rm', '-q', name);
      git(work, 'commit', '-q', '--allow-empty', '-m', `C${n}`);
      if (c.tag) git(work, 'tag', c.tag);
    });
    if (!offMain) git(work, 'push', '-q', 'origin', 'main');
    const sha = git(work, 'rev-parse', 'HEAD');
    git(work, 'tag', 'v1.2.3', sha);
    git(work, 'push', '-q', 'origin', '--tags');

    const checkout = join(dir, 'checkout');
    git(dir, 'clone', '-q', origin, checkout);
    git(checkout, 'checkout', '-q', sha);

    const runnerTemp = join(dir, 'runner');
    git(dir, 'init', '-q', runnerTemp);
    // gitleaks stub: exit 1 when the range contains the marker, unless the
    // rules files it was given (--config, --gitleaks-ignore-path) contain ALLOW.
    writeFileSync(
      join(runnerTemp, 'gitleaks'),
      [
        '#!/usr/bin/env bash',
        'prev=""; rules=()',
        'for a in "$@"; do',
        '  case "$a" in --log-opts=*) opts="${a#--log-opts=}";; esac',
        '  case "$prev" in --config|--gitleaks-ignore-path) rules+=("$a");; esac',
        '  prev="$a"',
        'done',
        `if git log -p $opts | grep -q ${MARKER}; then`,
        `  if grep -q ${ALLOW} "\${rules[@]}"; then echo "stub: marker allowed by the rules"; exit 0; fi`,
        '  echo "stub: marker found"; exit 1',
        'fi',
        'echo "stub: no marker"',
      ].join('\n'),
    );
    chmodSync(join(runnerTemp, 'gitleaks'), 0o755);
    const script = join(dir, 'step.sh');
    writeFileSync(script, scanStepRun(WORKFLOW));
    const summary = join(dir, 'summary');
    writeFileSync(summary, '');

    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: checkout,
      env: {
        ...gitEnv(dir),
        RUNNER_TEMP: runnerTemp,
        GITHUB_STEP_SUMMARY: summary,
        EVENT: 'push',
        PR_BASE: '',
        PR_HEAD: '',
        PUSH_BEFORE: ZERO,
        SHA: sha,
        REF_NAME: 'v1.2.3',
        REF_TYPE: 'tag',
        DEFAULT_BRANCH: 'main',
      },
      encoding: 'utf8',
    });
    return {
      status: r.status,
      log: `${r.stdout}${r.stderr}`,
      summary: readFileSync(summary, 'utf8'),
      sha,
    };
  };

  it('scans only the commits since the previous release tag', () => {
    const r = runTagScan([{}, { tag: 'v1.2.2' }, {}, {}]);
    expect(r.log).toContain('Previous release tag: v1.2.2');
    expect(r.log).toContain('Scanning 2 commit(s)');
    expect(r.log).toContain('stub: no marker');
    expect(r.status).toBe(0);
  });

  it('fails on a marker in a commit since the previous release tag', () => {
    const r = runTagScan([{}, { tag: 'v1.2.2' }, { leak: true }, {}]);
    expect(r.log).toContain('Scanning 2 commit(s)');
    expect(r.log).toContain('stub: marker found');
    expect(r.status).toBe(1);
  });

  it('ignores a marker in a commit before the previous release tag', () => {
    const r = runTagScan([{ leak: true }, { tag: 'v1.2.2' }, {}]);
    expect(r.log).toContain('Previous release tag: v1.2.2');
    expect(r.log).toContain('Scanning 1 commit(s)');
    expect(r.log).toContain('stub: no marker');
    expect(r.status).toBe(0);
  });

  it('uses the nearest previous release tag, not an older one or a non-release tag', () => {
    const r = runTagScan([{ tag: 'v1.2.1' }, { tag: 'v1.2.2' }, { tag: 'docs-1' }, {}]);
    expect(r.log).toContain('Previous release tag: v1.2.2');
    expect(r.log).toContain('Scanning 2 commit(s)');
    expect(r.status).toBe(0);
  });

  it('scans the whole history for the first release tag', () => {
    const clean = runTagScan([{}, {}, {}]);
    expect(clean.log).toContain('No previous release tag; scanning the whole history');
    expect(clean.log).toContain('Scanning 3 commit(s)');
    expect(clean.status).toBe(0);

    const leak = runTagScan([{ leak: true }, {}, {}]);
    expect(leak.log).toContain('Scanning 3 commit(s)');
    expect(leak.log).toContain('stub: marker found');
    expect(leak.status).toBe(1);
  });

  // Rules for a tag: the tagged commit's own rules when it is on main;
  // otherwise the previous release tag's rules, or the built-in rules.

  it('tag on main: applies an allowlist merged to main since the previous tag', () => {
    for (const file of ['.gitleaksignore', '.gitleaks.toml']) {
      const r = runTagScan([
        {},
        { tag: 'v1.2.2' },
        { files: { [file]: `${ALLOW}\n` } },
        { leak: true },
      ]);
      expect(r.log, file).toContain(`${r.sha} is on main; using its rules.`);
      expect(r.log, file).toContain(`Rules from ${r.sha}: ${file}`);
      expect(r.log, file).toContain('stub: marker allowed by the rules');
      expect(r.status, file).toBe(0);
    }
  });

  it('tag on main: recovers after a finding, by removing it and adding an ignore entry on main', () => {
    // Without the ignore entry the same history fails.
    const failing = runTagScan([{}, { tag: 'v1.2.2' }, {}, { leak: true }]);
    expect(failing.log).toContain('stub: marker found');
    expect(failing.status).toBe(1);

    const r = runTagScan([
      {},
      { tag: 'v1.2.2' },
      {},
      { leak: true },
      { remove: ['leak3.txt'] },
      { files: { '.gitleaksignore': `${ALLOW}\n` } },
    ]);
    expect(r.log).toContain('Scanning 4 commit(s)');
    expect(r.log).toContain(`Rules from ${r.sha}: .gitleaksignore`);
    expect(r.log).toContain('stub: marker allowed by the rules');
    expect(r.status).toBe(0);
  });

  // A rule change in the range applies to that range. The scan reports it so
  // the approver can review it; the scan result does not change.
  const RULES_WARNING = '::warning::The scan rules changed since';

  it('tag on main: warns and adds a summary line when the rules changed since the previous tag', () => {
    const r = runTagScan([
      {},
      { tag: 'v1.2.2' },
      { files: { '.gitleaks.toml': '[extend]\n' } },
      {},
    ]);
    expect(r.status).toBe(0);
    expect(r.log).toContain('Rules changed since v1.2.2:');
    expect(r.log).toContain(`${RULES_WARNING} v1.2.2: .gitleaks.toml.`);
    expect(r.summary).toContain('Scan rules changed since v1.2.2 (.gitleaks.toml)');
    expect(r.summary).toContain('.gitleaks.toml | 1 +');
  });

  it('tag on main: no warning when the rules did not change since the previous tag', () => {
    const r = runTagScan([
      { files: { '.gitleaksignore': 'x\n', '.gitleaks.toml': '[extend]\n' } },
      { tag: 'v1.2.2' },
      {},
    ]);
    expect(r.status).toBe(0);
    expect(r.log).toContain(`Rules from ${r.sha}: .gitleaks.toml .gitleaksignore`);
    expect(r.log).not.toContain('Rules changed since');
    expect(r.log).not.toContain(RULES_WARNING);
    expect(r.summary).toBe('');
  });

  it('tag on main: a secret allowlisted in the same range passes, with the warning (the accepted trade-off)', () => {
    const r = runTagScan([
      {},
      { tag: 'v1.2.2' },
      { leak: true, files: { '.gitleaks.toml': `${ALLOW}\n` } },
    ]);
    expect(r.log).toContain('stub: marker allowed by the rules');
    expect(r.status).toBe(0);
    expect(r.log).toContain(`${RULES_WARNING} v1.2.2: .gitleaks.toml.`);
    expect(r.summary).toContain('Scan rules changed since v1.2.2 (.gitleaks.toml)');
  });

  it('first tag on main: reports the rules files at the tagged commit', () => {
    const r = runTagScan([
      { files: { '.gitleaksignore': 'x\n', '.gitleaks.toml': '[extend]\n' } },
      {},
    ]);
    expect(r.status).toBe(0);
    expect(r.log).toContain(
      `${RULES_WARNING} the start of the history: .gitleaks.toml .gitleaksignore.`
    );
    expect(r.summary).toContain('Scan rules changed since the start of the history');
  });

  it('tag off main: no rules warning, since its own rules are not used', () => {
    const r = runTagScan(
      [{}, { tag: 'v1.2.2' }, { files: { '.gitleaks.toml': `${ALLOW}\n` } }],
      true
    );
    expect(r.log).not.toContain(RULES_WARNING);
    expect(r.summary).toBe('');
  });

  it('tag off main: does not use rules added by its own commits', () => {
    for (const file of ['.gitleaksignore', '.gitleaks.toml']) {
      const r = runTagScan(
        [{}, { tag: 'v1.2.2' }, { leak: true, files: { [file]: `${ALLOW}\n` } }],
        true
      );
      expect(r.log, file).toContain(`${r.sha} is not on main`);
      expect(r.log, file).toContain("Rules: built-in rules, no baseline (none found at 'v1.2.2')");
      expect(r.log, file).toContain('stub: marker found');
      expect(r.status, file).toBe(1);
    }
  });

  it('tag off main: uses the rules of the previous release tag', () => {
    const r = runTagScan(
      [{ files: { '.gitleaksignore': `${ALLOW}\n` } }, { tag: 'v1.2.2' }, { leak: true }],
      true
    );
    expect(r.log).toContain('Rules from v1.2.2: .gitleaksignore');
    expect(r.log).toContain('stub: marker allowed by the rules');
    expect(r.status).toBe(0);
  });

  it('first tag on main: uses the rules of the tagged commit', () => {
    const r = runTagScan([{}, { leak: true, files: { '.gitleaksignore': `${ALLOW}\n` } }]);
    expect(r.log).toContain('No previous release tag');
    expect(r.log).toContain(`Rules from ${r.sha}: .gitleaksignore`);
    expect(r.log).toContain('stub: marker allowed by the rules');
    expect(r.status).toBe(0);
  });

  it('first tag off main: uses the built-in rules with no baseline', () => {
    for (const file of ['.gitleaksignore', '.gitleaks.toml']) {
      const r = runTagScan([{}, { leak: true, files: { [file]: `${ALLOW}\n` } }], true);
      expect(r.log, file).toContain('No previous release tag');
      expect(r.log, file).toContain(
        "Rules: built-in rules, no baseline (none found at 'no trusted ref')"
      );
      expect(r.log, file).toContain('stub: marker found');
      expect(r.status, file).toBe(1);
    }
  });

  it('scans the commits of a tag that is not on main', () => {
    const r = runTagScan([{}, { tag: 'v1.2.2' }, { leak: true }], true);
    expect(r.log).toContain('Scanning 1 commit(s)');
    expect(r.log).toContain('stub: marker found');
    expect(r.status).toBe(1);
  });
});
