import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Checks what `npm pack` puts in the published package (#246). Coding agents
// read the installed package in node_modules, so the tarball must hold
// AGENTS.md and the skill next to dist/, README.md and CHANGELOG.md, and every
// relative link in those agent docs must point to a file in the tarball.
//
// pnpm test runs before pnpm build on CI, and npm pack lists only files that
// exist. So the test copies the repository to a temporary directory, writes a
// stub for every dist file package.json names, and packs that copy without
// running scripts. It reads nothing from the registry.

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SKIP = new Set(['node_modules', 'dist', '.git', 'coverage', '.pnpm-store']);

const npmMissing = spawnSync('npm', ['--version']).status !== 0;
if (npmMissing && process.env.CI) {
  throw new Error('the package contents test needs npm on PATH; it is never skipped on CI');
}
if (npmMissing) console.warn('Skipping the package contents test: npm not found on PATH.');

/** Every "./dist/..." path in package.json (main, module, types and exports) */
function distPaths(pkg: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === 'string') {
      if (value.startsWith('./dist/')) out.add(value.slice(2));
    } else if (value && typeof value === 'object') {
      for (const v of Object.values(value)) walk(v);
    }
  };
  const { main, module, types, exports } = pkg as Record<string, unknown>;
  walk([main, module, types, exports]);
  return [...out].sort();
}

/** Every file under `dir`, as a posix path relative to `base` */
function filesUnder(dir: string, base: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(path, base));
    else if (e.isFile()) out.push(relative(base, path).split(sep).join('/'));
  }
  return out.sort();
}

/** Packs `dir` with npm and returns the packed file paths */
function packedFiles(dir: string): string[] {
  const env: NodeJS.ProcessEnv = {};
  // pnpm sets npm_config_* variables for its scripts; npm warns about or
  // misreads some of them, so npm gets a clean environment.
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^npm_/i.test(k)) env[k] = v;
  }
  env.npm_config_update_notifier = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`npm pack failed (${String(r.status)}): ${r.stderr}`);
  const report = JSON.parse(r.stdout) as { files: { path: string }[] }[];
  return report[0]!.files.map((f) => f.path).sort();
}

/** Relative markdown links in `text`: target path (without #anchor) and line */
function relativeLinks(text: string): { target: string; line: number }[] {
  const out: { target: string; line: number }[] = [];
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const href = m[1]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#')) continue;
    const target = href.split('#')[0]!;
    out.push({ target, line: text.slice(0, m.index).split('\n').length });
  }
  return out;
}

describe.skipIf(npmMissing)('npm package contents (#246)', () => {
  // The copy and the pack run in beforeAll, so a skipped suite (no npm on a
  // local machine) or a filtered run (vitest -t) does neither.
  let work = '';
  let dist: string[] = [];
  let packed: string[] = [];
  let skillFiles: string[] = [];

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'package-contents-'));
    cpSync(root, work, {
      recursive: true,
      filter: (src) => {
        const parts = relative(root, src).split(sep);
        return !SKIP.has(parts[0]!) && !parts.includes('node_modules');
      },
    });
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as unknown;
    dist = distPaths(pkg);
    for (const file of dist) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), '// stub\n');
    }
    packed = packedFiles(work);
    skillFiles = filesUnder(join(root, 'skills'), root);
  });
  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it('package.json names dist files to stub', () => {
    expect(dist).toContain('dist/index.js');
    expect(dist).toContain('dist/chain/index.cjs');
  });

  it('contains dist, README.md, CHANGELOG.md and AGENTS.md', () => {
    for (const file of [...dist, 'README.md', 'CHANGELOG.md', 'AGENTS.md', 'package.json']) {
      expect(packed, `${file} is not in the package`).toContain(file);
    }
  });

  it('contains every file under skills/', () => {
    expect(skillFiles).toContain('skills/swarm-provenance-sdk/SKILL.md');
    for (const file of skillFiles) expect(packed, `${file} is not in the package`).toContain(file);
  });

  it('leaves out the repository-only files', () => {
    expect(packed).not.toContain('CLAUDE.md');
    expect(packed.filter((f) => /^(src|tests|scripts|examples|\.github)\//.test(f))).toEqual([]);
  });

  it('every relative link in the agent docs points to a file in the package', () => {
    const docs = packed.filter((f) => f === 'AGENTS.md' || /^skills\/.*\.md$/.test(f));
    expect(docs).toContain('AGENTS.md');
    const broken: string[] = [];
    for (const doc of docs) {
      const text = readFileSync(join(work, doc), 'utf8');
      for (const { target, line } of relativeLinks(text)) {
        const resolved = posix.normalize(posix.join(posix.dirname(doc), target));
        if (!packed.includes(resolved)) {
          broken.push(`${doc} line ${line}: links to ${target}, which is not in the package`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
