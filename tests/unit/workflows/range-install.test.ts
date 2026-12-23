import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Tests .github/workflows/range-install.yml, scripts/use-peer-ranges.mjs and
// .github/dependabot.yml (#279). The weekly run installs from the declared
// ranges, not the lockfile, with the peer ranges for the peer dependencies,
// and has read-only access. Dependabot never changes an @x402 version: the
// lockfile pins the lower bound of the peer range, and the range is widened
// by hand (tests/unit/x402-range.test.ts). The files are read as text; a
// reshaped file fails the test instead of being skipped.

const root = fileURLToPath(new URL('../../../', import.meta.url));
const WORKFLOW = readFileSync(`${root}.github/workflows/range-install.yml`, 'utf8');
const DEPENDABOT = readFileSync(`${root}.github/dependabot.yml`, 'utf8');
const SCRIPT = `${root}scripts/use-peer-ranges.mjs`;

/** The lines of a top-level key's block, without blank lines and comments */
function topLevelBlock(text: string, key: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf(`${key}:`);
  if (start < 0) throw new Error(`no top-level "${key}:" key`);
  const block: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (!l.startsWith(' ')) break;
    block.push(l.trimEnd());
  }
  return block;
}

/** The `run:` values of the workflow, in order (all are one-line) */
function runs(text: string): string[] {
  return [...text.matchAll(/^ +run: (.*)$/gm)].map((m) => m[1]!.trim());
}

/** The update entries of dependabot.yml, keyed by package-ecosystem */
function dependabotEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  const parts = text.split(/^ {2}- package-ecosystem: /m).slice(1);
  for (const part of parts) {
    const name = /^"([^"]+)"/.exec(part)?.[1];
    if (!name) throw new Error(`dependabot.yml: unreadable entry "${part.slice(0, 40)}"`);
    entries.set(name, part.replace(/^ *#.*\n/gm, ''));
  }
  return entries;
}

describe('range-install.yml (#279)', () => {
  it('runs on a weekly schedule and by hand, and on nothing else', () => {
    expect(topLevelBlock(WORKFLOW, 'on')).toEqual([
      '  schedule:',
      "    - cron: '17 5 * * 1'",
      '  workflow_dispatch:',
    ]);
  });

  it('has read-only access', () => {
    expect(topLevelBlock(WORKFLOW, 'permissions')).toEqual(['  contents: read']);
    expect(WORKFLOW.match(/^\s*permissions:/gm)).toHaveLength(1);
    expect(WORKFLOW).not.toMatch(/: write\b/);
    expect(WORKFLOW).toContain('persist-credentials: false');
  });

  it('pins every action by commit SHA with a version comment', () => {
    const uses = [...WORKFLOW.matchAll(/^ +(?:- )?uses: (.*)$/gm)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('sets the peer ranges, installs without the lockfile, then type checks, tests and builds', () => {
    expect(runs(WORKFLOW)).toEqual([
      'node scripts/use-peer-ranges.mjs',
      'pnpm install --config.lockfile=false',
      'pnpm list --depth 0',
      'pnpm typecheck',
      'pnpm test',
      'pnpm build',
    ]);
    expect(WORKFLOW).not.toMatch(/frozen-lockfile/);
    // setup-node's pnpm cache is keyed on the lockfile
    expect(WORKFLOW).not.toMatch(/^\s*cache:/m);
  });

  it('has no "for v in" loop (x402-range.test.ts reads the one in ci.yml)', () => {
    expect(WORKFLOW).not.toMatch(/for v in/);
  });
});

describe('scripts/use-peer-ranges.mjs (#279)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-ranges-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (pkg: object) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
    const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
    return {
      ...r,
      pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>,
    };
  };

  it('sets each devDependency that is also a peer dependency to its peer range', () => {
    const r = run({
      name: 'x',
      dependencies: { '@noble/hashes': '^1.3.3' },
      devDependencies: {
        '@x402/fetch': '^2.5.0',
        viem: '^2.46.3',
        vitest: '^3.2.7',
        same: '^1.0.0',
      },
      peerDependencies: {
        '@x402/fetch': '>=2.5.0 <2.33.0',
        viem: '^2.0.0',
        same: '^1.0.0',
        onlyPeer: '^4.0.0',
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.pkg.devDependencies).toEqual({
      '@x402/fetch': '>=2.5.0 <2.33.0',
      viem: '^2.0.0',
      vitest: '^3.2.7',
      same: '^1.0.0',
    });
    expect(r.pkg.dependencies).toEqual({ '@noble/hashes': '^1.3.3' });
    expect(r.pkg.peerDependencies).toEqual({
      '@x402/fetch': '>=2.5.0 <2.33.0',
      viem: '^2.0.0',
      same: '^1.0.0',
      onlyPeer: '^4.0.0',
    });
    expect(r.stdout).toContain('@x402/fetch: ^2.5.0 -> >=2.5.0 <2.33.0');
  });

  it('covers both @x402 packages of the real package.json', () => {
    const real = JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as {
      devDependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    const r = run(real);
    expect(r.status, r.stderr).toBe(0);
    const dev = r.pkg.devDependencies as Record<string, string>;
    for (const name of ['@x402/fetch', '@x402/evm']) {
      expect(dev[name]).toBe(real.peerDependencies[name]);
    }
  });
});

describe('dependabot.yml (#279)', () => {
  const entries = dependabotEntries(DEPENDABOT);

  it('updates GitHub Actions and npm, weekly, into development', () => {
    expect([...entries.keys()].sort()).toEqual(['github-actions', 'npm']);
    for (const [name, text] of entries) {
      expect(text, name).toContain('\n    directory: "/"\n');
      expect(text, name).toContain('\n    target-branch: "development"\n');
      expect(text, name).toContain('\n    schedule:\n      interval: "weekly"\n');
      expect(text, name).toMatch(
        /\n {4}groups:\n {6}[\w-]+:\n {8}update-types: \["minor", "patch"\]\n/
      );
    }
  });

  it('never changes an @x402 version, a viem major or a range for a minor or patch update', () => {
    const npm = entries.get('npm')!;
    expect(npm).toContain('\n    versioning-strategy: "increase-if-necessary"\n');
    expect(npm).toContain('\n      - dependency-name: "@x402/*"\n');
    expect(npm).not.toMatch(/- dependency-name: "@x402\/\*"\n {8}update-types/);
    expect(npm).toContain(
      '\n      - dependency-name: "viem"\n        update-types: ["version-update:semver-major"]\n'
    );
  });
});
