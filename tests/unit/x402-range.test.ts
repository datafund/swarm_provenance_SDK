import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Checks that the @x402 versions CI tests match the peer range in package.json
// (#214). The peer range is widened only to tested versions, so:
// - the highest version in the ci.yml payment loop is on the newest minor the
//   range allows (for `<2.33.0`, a 2.32.x);
// - every loop version is inside the range, and the loop installs both
//   @x402/fetch and @x402/evm at the loop version;
// - the range's lower bound is the version the lockfile pins (the ci.yml
//   comment says the lockfile tests the lower bound);
// - the README "Tested with" and "peer range" text, the publish.yml comment,
//   the ci.yml comment and the CLAUDE.md peer range line state the same versions.
// The parsing is strict: text it cannot find is reported, never skipped.

const root = fileURLToPath(new URL('../../', import.meta.url));

interface Files {
  packageJson: string;
  ciYml: string;
  lockfile: string;
  readme: string;
  publishYml: string;
  claudeMd: string;
  changelog: string;
}

const FILE_NAMES: Record<keyof Files, string> = {
  packageJson: 'package.json',
  ciYml: '.github/workflows/ci.yml',
  lockfile: 'pnpm-lock.yaml',
  readme: 'README.md',
  publishYml: '.github/workflows/publish.yml',
  claudeMd: 'CLAUDE.md',
  changelog: 'CHANGELOG.md',
};

function readRepoFiles(): Files {
  const read = (name: string) => readFileSync(`${root}${name}`, 'utf8');
  return {
    packageJson: read(FILE_NAMES.packageJson),
    ciYml: read(FILE_NAMES.ciYml),
    lockfile: read(FILE_NAMES.lockfile),
    readme: read(FILE_NAMES.readme),
    publishYml: read(FILE_NAMES.publishYml),
    claudeMd: read(FILE_NAMES.claudeMd),
    changelog: read(FILE_NAMES.changelog),
  };
}

type Version = [number, number, number];

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function parseVersion(text: string): Version | undefined {
  const m = VERSION.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

const show = (v: Version) => v.join('.');

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 1-based line number of a character index */
function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** Every match of a global regex, with its line number */
function findAll(text: string, re: RegExp): { m: RegExpExecArray; line: number }[] {
  const out: { m: RegExpExecArray; line: number }[] = [];
  for (const m of text.matchAll(re)) out.push({ m, line: lineAt(text, m.index ?? 0) });
  return out;
}

/**
 * The text with every run of whitespace (line breaks included) collapsed to one
 * space, and for each character of it the line it came from. Prose may wrap
 * anywhere, so README sentences are matched on this form.
 */
function collapse(text: string): { text: string; lineOf: (index: number) => number } {
  let out = '';
  const lines: number[] = [];
  let line = 1;
  let inSpace = false;
  for (const ch of text) {
    if (/\s/.test(ch)) {
      if (!inSpace) {
        out += ' ';
        lines.push(line);
        inSpace = true;
      }
      if (ch === '\n') line++;
    } else {
      out += ch;
      lines.push(line);
      inSpace = false;
    }
  }
  return { text: out, lineOf: (index) => lines[index] ?? line };
}

const RANGE = /^>=(\d+\.\d+\.\d+) <(\d+)\.(\d+)\.0$/;
const LOOP_STEP = '      - name: Payment policy across the tested @x402 range\n';
const LOOP_LINE = /^ *for v in ((?:\d+\.\d+\.\d+)(?: \d+\.\d+\.\d+)*); do$/gm;
const PAYMENT_TESTS = [
  'tests/unit/x402-policy.test.ts',
  'tests/unit/payment.test.ts',
  'tests/unit/idempotency.test.ts',
  'tests/unit/payment-receipt.test.ts',
];

/** What the files say, once the peer range and the loop have been parsed */
interface Facts {
  range: string;
  lower: Version;
  upper: Version;
  matrix: Version[];
  top: Version;
}

/** Returns the problems found (an empty list means everything agrees), and the parsed facts */
function checkX402Range(files: Files): { problems: string[]; facts?: Facts } {
  const problems: string[] = [];
  const at = (file: keyof Files, line: number, why: string) =>
    problems.push(`${FILE_NAMES[file]} line ${line}: ${why}`);

  // --- package.json peer range -------------------------------------------
  let pkg: { peerDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(files.packageJson) as typeof pkg;
  } catch (error) {
    return { problems: [`package.json: not valid JSON (${String(error)})`] };
  }
  const peerLine = (name: string) => {
    const block = files.packageJson.indexOf('"peerDependencies"');
    const i = block < 0 ? -1 : files.packageJson.indexOf(`"${name}":`, block);
    return i < 0 ? 1 : lineAt(files.packageJson, i);
  };
  const fetchRange = pkg.peerDependencies?.['@x402/fetch'];
  const evmRange = pkg.peerDependencies?.['@x402/evm'];
  if (fetchRange === undefined || evmRange === undefined) {
    return { problems: ['package.json: peerDependencies must list both @x402/fetch and @x402/evm'] };
  }
  if (fetchRange !== evmRange) {
    at('packageJson', peerLine('@x402/evm'), `@x402/evm peer range "${evmRange}" differs from @x402/fetch "${fetchRange}"; they must be equal`);
  }
  const rangeMatch = RANGE.exec(fetchRange);
  if (!rangeMatch) {
    at('packageJson', peerLine('@x402/fetch'), `@x402/fetch peer range "${fetchRange}" is not of the form ">=X.Y.Z <M.N.0"`);
    return { problems };
  }
  const lower = parseVersion(rangeMatch[1]!)!;
  const upper: Version = [Number(rangeMatch[2]), Number(rangeMatch[3]), 0];
  if (upper[1] === 0) {
    at('packageJson', peerLine('@x402/fetch'), `the upper bound <${show(upper)} has no known newest minor; use a minor bound such as <${upper[0] - 1}.N.0`);
    return { problems };
  }
  if (compare(lower, upper) >= 0) {
    at('packageJson', peerLine('@x402/fetch'), `the peer range "${fetchRange}" is empty`);
    return { problems };
  }
  const range = fetchRange;
  const newestMinor: [number, number] = [upper[0], upper[1] - 1];

  // --- ci.yml payment loop -------------------------------------------------
  const stepStart = files.ciYml.indexOf(LOOP_STEP);
  if (stepStart < 0 || files.ciYml.indexOf(LOOP_STEP, stepStart + 1) >= 0) {
    problems.push(`.github/workflows/ci.yml: expected exactly one step "${LOOP_STEP.trim().slice(2)}"`);
    return { problems };
  }
  const afterName = stepStart + LOOP_STEP.length;
  const nextStep = /^ {6}- |^ {2}\S|^\S/m.exec(files.ciYml.slice(afterName));
  const stepText = files.ciYml.slice(stepStart, nextStep ? afterName + nextStep.index : undefined);
  const stepLine = lineAt(files.ciYml, stepStart);
  const allLoops = findAll(files.ciYml, /^ *for v in .*$/gm);
  const loops = findAll(stepText, LOOP_LINE);
  if (allLoops.length !== 1 || loops.length !== 1) {
    at('ciYml', stepLine, `the payment step must contain exactly one line "for v in X.Y.Z ...; do" and the file no other "for v in" line (found ${loops.length} in the step, ${allLoops.length} in the file)`);
    return { problems };
  }
  const loopLine = stepLine + loops[0]!.line - 1;
  const matrixText = loops[0]!.m[1]!.split(' ');
  const matrix = matrixText.map((v) => parseVersion(v)!);
  for (let i = 1; i < matrix.length; i++) {
    if (compare(matrix[i - 1]!, matrix[i]!) >= 0) {
      at('ciYml', loopLine, `the loop versions must be in ascending order without repeats (${matrixText[i - 1]} then ${matrixText[i]})`);
    }
  }
  for (const v of matrix) {
    if (compare(v, lower) < 0 || compare(v, upper) >= 0) {
      at('ciYml', loopLine, `${show(v)} is outside the peer range "${range}" (package.json)`);
    }
  }
  const top = [...matrix].sort(compare).at(-1)!;
  if (top[0] !== newestMinor[0] || top[1] !== newestMinor[1]) {
    at('ciYml', loopLine, `the highest tested version is ${show(top)}, but the peer range "${range}" allows ${newestMinor.join('.')}.x: test a ${newestMinor.join('.')}.x version here or lower the upper bound in package.json`);
  }
  const facts: Facts = { range, lower, upper, matrix, top };

  // The loop body must install both packages at the loop version, and nothing
  // else at a fixed version, or the loop tests something else than it names.
  const loopStart = (loops[0]!.m.index ?? 0) + loops[0]!.m[0].length;
  const doneAt = /^ *done$/m.exec(stepText.slice(loopStart));
  if (!doneAt) {
    at('ciYml', loopLine, 'no "done" line closes the loop');
  } else {
    const body = stepText.slice(loopStart, loopStart + doneAt.index);
    const installs = findAll(body, /^ *pnpm add -D( [^ \n]+)+ *$/gm).filter(({ m }) => {
      const words = m[0].trim().split(' ');
      return words.includes('@x402/fetch@$v') && words.includes('@x402/evm@$v');
    });
    if (installs.length !== 1) {
      at('ciYml', loopLine + 1, 'the loop must have one line "pnpm add -D @x402/fetch@$v @x402/evm@$v"');
    }
    for (const { m, line } of findAll(body, /@x402\/[a-z-]+@(?!\$v\b)\S*/g)) {
      at('ciYml', loopLine + line - 1, `the loop installs "${m[0]}"; it must install @x402 packages at the loop version ($v)`);
    }
    // ...and run the payment tests, without ignoring their result
    const runs = findAll(body, /^ *pnpm vitest run( [^ \n]+)+ *$/gm).filter(({ m }) =>
      PAYMENT_TESTS.every((file) => m[0].split(' ').includes(file))
    );
    if (runs.length !== 1) {
      at('ciYml', loopLine + 1, `the loop must have one line "pnpm vitest run ${PAYMENT_TESTS.join(' ')}"`);
    }
    for (const { line } of findAll(body, /\|\|/g)) {
      at('ciYml', loopLine + line - 1, 'the loop must not use "||": a failing payment test must fail the step');
    }
  }

  // --- ci.yml comment --------------------------------------------------------
  const pins = findAll(stepText, /pins @x402 (\d+\.\d+\.\d+) \(lower bound\)/g);
  if (pins.length !== 1) {
    at('ciYml', stepLine, 'the payment step comment must say once "pins @x402 X.Y.Z (lower bound)"');
  } else if (pins[0]!.m[1] !== show(lower)) {
    at('ciYml', stepLine + pins[0]!.line - 1, `the comment says the lockfile pins ${pins[0]!.m[1]}, but the peer range lower bound is ${show(lower)}`);
  }
  const upperNotes = findAll(stepText, /(\d+\.\d+\.\d+) is the upper\s*(?:#\s*)?bound/g);
  if (upperNotes.length !== 1) {
    at('ciYml', stepLine, 'the payment step comment must say once "X.Y.Z is the upper bound"');
  } else if (upperNotes[0]!.m[1] !== show(top)) {
    at('ciYml', stepLine + upperNotes[0]!.line - 1, `the comment names ${upperNotes[0]!.m[1]} as the upper bound, but the highest tested version is ${show(top)}`);
  }

  // --- pnpm-lock.yaml: the lower bound -------------------------------------
  const importer = /^importers:\n\n {2}\.:\n([\s\S]*?)(?=^\S|^ {2}\S)/m.exec(files.lockfile);
  if (!importer) {
    problems.push('pnpm-lock.yaml: no "importers:" block for "." found');
  } else {
    const base = importer.index + importer[0].indexOf(importer[1]!);
    for (const name of ['@x402/fetch', '@x402/evm']) {
      const re = new RegExp(`^ {6}'${escapeRegExp(name)}':\\n {8}specifier: [^\\n]*\\n {8}version: (\\d+\\.\\d+\\.\\d+)(?:\\(|$)`, 'gm');
      const found = findAll(importer[1]!, re);
      if (found.length !== 1) {
        problems.push(`pnpm-lock.yaml: expected one "${name}" entry with a version in the "." importer, found ${found.length}`);
      } else if (found[0]!.m[1] !== show(lower)) {
        at('lockfile', lineAt(files.lockfile, base) + found[0]!.line - 1, `${name} is locked at ${found[0]!.m[1]}, but the peer range lower bound is ${show(lower)}; the lockfile must test the lower bound`);
      }
    }
  }

  // --- README.md (matched with line breaks collapsed) ------------------------
  const readme = collapse(files.readme);
  // Every "tested with" must name the tested @x402 versions in the one form
  // this test reads, so a reworded or wrapped sentence cannot go stale unseen.
  const tested = findAll(readme.text, /tested with/gi);
  if (tested.length === 0) {
    problems.push('README.md: no "Tested with `@x402/*` X to Y" text found');
  }
  for (const { m } of tested) {
    const index = m.index ?? 0;
    const rest = readme.text.slice(index);
    const line = readme.lineOf(index);
    const parsed = /^tested with `@x402\/\*` (\d+\.\d+\.\d+) to (\d+\.\d+\.\d+)/i.exec(rest);
    if (!parsed) {
      at('readme', line, `"${rest.slice(0, 50)}..." is not of the form "tested with \`@x402/*\` X.Y.Z to X.Y.Z"`);
    } else if (parsed[1] !== show(lower) || parsed[2] !== show(top)) {
      at('readme', line, `says tested with ${parsed[1]} to ${parsed[2]}; expected ${show(lower)} (peer range lower bound) to ${show(top)} (highest version in the ci.yml loop)`);
    }
  }
  // Every "peer range" must be followed, within the sentence, by the range in backticks.
  for (const { m } of findAll(readme.text, /peer range/gi)) {
    const index = m.index ?? 0;
    const line = readme.lineOf(index);
    const stated = /^peer range[^`.]{0,40}`([^`]+)`/i.exec(readme.text.slice(index));
    if (!stated) {
      at('readme', line, `"${readme.text.slice(index, index + 50)}..." names no range; write the peer range in backticks after "peer range"`);
    } else if (stated[1] !== range) {
      at('readme', line, `states peer range "${stated[1]}", package.json has "${range}"`);
    }
  }
  for (const { m, line } of findAll(files.readme, /@x402\/(?:fetch|evm)@(\S+)/g)) {
    const v = parseVersion(m[1]!.replace(/^[~^]/, ''));
    if (!v || compare(v, lower) < 0 || compare(v, upper) >= 0) {
      at('readme', line, `installs @x402 version "${m[1]}", which is not a version inside the peer range "${range}"`);
    }
  }

  // --- publish.yml comment ---------------------------------------------------
  const pub = /^ *# The ci\.yml matrix:.*\n(?: *#.*\n)*/m.exec(files.publishYml);
  if (!pub) {
    problems.push('.github/workflows/publish.yml: no "# The ci.yml matrix:" comment found');
  } else {
    const listed = (pub[0].match(/\d+\.\d+\.\d+/g) ?? []).join(' ');
    if (listed !== matrixText.join(' ')) {
      at('publishYml', lineAt(files.publishYml, pub.index), `the comment lists @x402 "${listed}", the ci.yml loop tests "${matrixText.join(' ')}"`);
    }
  }

  // --- CLAUDE.md -------------------------------------------------------------
  const claude = findAll(files.claudeMd, /^.*Peer range `([^`]+)`.*$/gim);
  if (claude.length !== 1) {
    problems.push(`CLAUDE.md: expected one line with "Peer range \`...\`", found ${claude.length}`);
  } else {
    const { m, line } = claude[0]!;
    if (m[1] !== range) at('claudeMd', line, `states peer range "${m[1]}", package.json has "${range}"`);
    const runs = /payment tests on (.*?) \(#/.exec(m[0]);
    const listed = (runs?.[1]?.match(/\d+\.\d+\.\d+/g) ?? []).join(' ');
    if (listed !== matrixText.join(' ')) {
      at('claudeMd', line, `lists the CI payment test versions as "${listed}", the ci.yml loop tests "${matrixText.join(' ')}"`);
    }
  }

  // --- every backticked `>=X.Y.Z <M.N.0` in the docs ------------------------
  // README.md, CLAUDE.md and the CHANGELOG.md section of the release the range
  // ships in must not state another range anywhere. That section is the newest
  // one that states a range: a pending section on top with no range (for
  // example "## Unreleased") does not hide the range of the release below it.
  // When no section states a range, the newest section is checked (it has none).
  const sections = [...files.changelog.matchAll(/^## .*\n[\s\S]*?(?=^## |(?![\s\S]))/gm)];
  if (sections.length === 0) problems.push('CHANGELOG.md: no "## " section found');
  const statesRange = (text: string) => /`(>= ?\d[^`]*<[^`]*)`/.test(collapse(text).text);
  const release = sections.find((s) => statesRange(s[0])) ?? sections[0];
  const docs: [keyof Files, string, number][] = [
    ['readme', files.readme, 0],
    ['claudeMd', files.claudeMd, 0],
    ['changelog', release?.[0] ?? '', release ? lineAt(files.changelog, release.index ?? 0) - 1 : 0],
  ];
  for (const [file, text, offset] of docs) {
    const flat = collapse(text);
    for (const { m } of findAll(flat.text, /`(>= ?\d[^`]*<[^`]*)`/g)) {
      if (m[1] !== range) {
        at(file, offset + flat.lineOf(m.index ?? 0), `states the range "${m[1]}", package.json has "${range}"`);
      }
    }
  }

  return { problems, facts };
}


/** A regex source for `text` that matches it with any whitespace (line breaks included) between words */
const loose = (text: string) => escapeRegExp(text).replace(/ /g, '\\s+');

/** Replaces the first match of `from` (every match if it is global); fails the test setup if there is none */
function replaced(text: string, from: string | RegExp, to: string, where: string): string {
  const next = typeof from === 'string' ? text.split(from).join(to) : text.replace(from, to);
  if (next === text) throw new Error(`test setup: "${String(from)}" not found in ${where}`);
  return next;
}

/**
 * The files as the next consistent widening would leave them: one more minor
 * tested and allowed, and every document updated. The self-tests below run on
 * both the real files and this copy, so they do not depend on today's versions.
 * Prose is edited by regex with any whitespace between words, so a reflowed
 * paragraph does not break the setup.
 */
function simulateNextWidening(files: Files, facts: Facts): Files {
  const top = show(facts.top);
  const next = show([facts.top[0], facts.top[1] + 1, 0]);
  const range = `>=${show(facts.lower)} <${facts.top[0]}.${facts.top[1] + 2}.0`;
  const oldRange = new RegExp(loose(facts.range), 'g');
  return {
    ...files,
    packageJson: replaced(files.packageJson, oldRange, range, 'package.json'),
    ciYml: replaced(
      replaced(files.ciYml, /(for v in [^;]+); do/, `$1 ${next}; do`, 'ci.yml'),
      /\d+\.\d+\.\d+(\s+is the upper)/,
      `${next}$1`,
      'ci.yml'
    ),
    readme: replaced(
      replaced(files.readme, oldRange, range, 'README.md'),
      new RegExp(`(\\bto\\s+)${escapeRegExp(top)}`, 'g'),
      `$1${next}`,
      'README.md'
    ),
    publishYml: replaced(files.publishYml, new RegExp(`(# The ci\\.yml matrix:[\\s\\S]*?)${escapeRegExp(top)}`), `$1${top}, ${next}`, 'publish.yml'),
    claudeMd: replaced(
      replaced(files.claudeMd, oldRange, range, 'CLAUDE.md'),
      new RegExp(`(payment tests on [\\s\\S]*?)${escapeRegExp(top)}`),
      `$1${top}, ${next}`,
      'CLAUDE.md'
    ),
    changelog: replaced(files.changelog, oldRange, range, 'CHANGELOG.md'),
  };
}

describe('@x402 peer range vs the CI test matrix (#214)', () => {
  const real = readRepoFiles();
  const checkedReal = checkX402Range(real);

  it('the repository files agree', () => {
    expect(checkedReal.problems).toEqual([]);
    expect(checkedReal.facts).toBeDefined();
  });

  // The self-tests edit the repository files, so they only make sense once
  // those agree. Until then the test above names what to fix, and nothing
  // here may throw while the file is collected.
  if (checkedReal.problems.length > 0 || !checkedReal.facts) {
    it.skip('self-tests (skipped until the repository files agree)', () => {});
    return;
  }
  let widened: Files | undefined;
  let widenError: unknown;
  try {
    widened = simulateNextWidening(real, checkedReal.facts);
  } catch (error) {
    widenError = error;
  }
  it('the next widening can be simulated on the repository files', () => {
    if (widenError) throw widenError;
  });

  const bases: [string, Files][] = [['the repository files', real]];
  if (widened) bases.push(['a simulated next widening', widened]);

  describe.each(bases)('self-tests on %s', (_name, base) => {
    const { problems: baseProblems, facts } = checkX402Range(base);

    it('the base files agree', () => {
      expect(baseProblems).toEqual([]);
    });
    if (!facts) return;

    const { range, lower, upper, matrix, top } = facts;
    const v = (major: number, minor: number) => `${major}.${minor}.0`;
    const newest = upper[1] - 1;
    const r = escapeRegExp;

    /** A copy of `base` with one edit; the edit must apply */
    const edited = (file: keyof Files, from: string | RegExp, to: string): Files => ({
      ...base,
      [file]: replaced(base[file], from, to, FILE_NAMES[file]),
    });
    /** Like `edited` for the first match of `from`, and the line the replacement starts on */
    const editedAt = (file: keyof Files, from: RegExp, to: string): { files: Files; line: number } => {
      const m = from.exec(base[file]);
      if (!m) throw new Error(`test setup: "${String(from)}" not found in ${FILE_NAMES[file]}`);
      const text = base[file].slice(0, m.index) + to + base[file].slice(m.index + m[0].length);
      return { files: { ...base, [file]: text }, line: lineAt(text, m.index) };
    };
    const problemsOf = (files: Files) => checkX402Range(files).problems.join('\n');
    const withPeer = (files: Files, peer: string): Files => ({
      ...files,
      packageJson: replaced(files.packageJson, `"${range}"`, `"${peer}"`, 'package.json'),
    });
    const loop = /for v in [^;]+; do/;

    it('fails when the @x402/fetch and @x402/evm ranges differ', () => {
      const files = edited('packageJson', `"@x402/evm": "${range}"`, `"@x402/evm": ">=${show(lower)} <${v(upper[0], upper[1] + 7)}"`);
      expect(problemsOf(files)).toMatch(/package\.json line \d+: @x402\/evm peer range .* differs/);
    });

    it('fails on a peer range it does not understand', () => {
      const files = withPeer(base, `^${show(lower)}`);
      const block = files.packageJson.indexOf('"peerDependencies"');
      const line = lineAt(files.packageJson, files.packageJson.indexOf('"@x402/fetch":', block));
      expect(problemsOf(files)).toMatch(new RegExp(`package\\.json line ${line}: .*not of the form`));
    });

    it('fails when the loop line is missing', () => {
      const files = edited('ciYml', loop, `for version in ${show(top)}; do`);
      expect(problemsOf(files)).toMatch(/ci\.yml line \d+: the payment step must contain exactly one line/);
    });

    it('fails when the payment step is missing', () => {
      const files = edited('ciYml', 'Payment policy across the tested @x402 range', 'Payment tests');
      expect(problemsOf(files)).toMatch(/ci\.yml: expected exactly one step/);
    });

    it('fails when the highest loop version is below the newest minor the range allows', () => {
      const low = v(upper[0], newest - 1);
      const files = edited('ciYml', loop, `for v in ${low}; do`);
      expect(problemsOf(files)).toMatch(new RegExp(`ci\\.yml line \\d+: the highest tested version is ${r(low)}, but the peer range .* allows ${upper[0]}\\.${newest}\\.x`));
    });

    it('fails when the range is widened past the tested versions', () => {
      const files = withPeer(base, `>=${show(lower)} <${v(upper[0], upper[1] + 8)}`);
      expect(problemsOf(files)).toMatch(new RegExp(`the highest tested version is ${r(show(top))}, but .* allows ${upper[0]}\\.${upper[1] + 7}\\.x`));
    });

    it('fails when a loop version is outside the range', () => {
      const outside = v(upper[0], newest + 1);
      const files = edited('ciYml', loop, `for v in ${matrix.map(show).join(' ')} ${outside}; do`);
      expect(problemsOf(files)).toMatch(new RegExp(`ci\\.yml line \\d+: ${r(outside)} is outside the peer range`));
    });

    it('fails when the loop installs a package at a fixed version', () => {
      const files = edited('ciYml', '@x402/fetch@$v', `@x402/fetch@${show(top)}`);
      const problems = problemsOf(files);
      expect(problems).toMatch(/ci\.yml line \d+: the loop must have one line "pnpm add -D /);
      expect(problems).toMatch(new RegExp(`ci\\.yml line \\d+: the loop installs "@x402/fetch@${r(show(top))}"`));
    });

    it('fails when the install line in the loop is commented out', () => {
      const files = edited('ciYml', /^( *)(pnpm add -D [^\n]*)$/m, '$1# $2');
      expect(problemsOf(files)).toMatch(/ci\.yml line \d+: the loop must have one line "pnpm add -D /);
    });

    it('fails when the loop ignores or skips the payment tests', () => {
      const ignored = edited('ciYml', /(pnpm vitest run [^\n]*)/, '$1 || true');
      expect(problemsOf(ignored)).toMatch(/ci\.yml line \d+: the loop must not use "\|\|"/);
      const skipped = edited('ciYml', /pnpm vitest run [^\n]*/, 'echo skipped');
      expect(problemsOf(skipped)).toMatch(/ci\.yml line \d+: the loop must have one line "pnpm vitest run /);
    });

    it('fails when the lockfile does not pin the lower bound', () => {
      const raised = `${lower[0]}.${lower[1] + 1}.0`;
      const files = withPeer(base, `>=${raised} <${show(upper)}`);
      const problems = problemsOf(files);
      expect(problems).toMatch(new RegExp(`pnpm-lock\\.yaml line \\d+: @x402/fetch is locked at \\d+\\.\\d+\\.\\d+, but the peer range lower bound is ${r(raised)}`));
      expect(problems).toMatch(/pnpm-lock\.yaml line \d+: @x402\/evm is locked/);
    });

    const testedWith = (flags: string) =>
      new RegExp(`tested\\s+with\\s+\`@x402/\\*\`\\s+${r(show(lower))}\\s+to\\s+${r(show(top))}`, flags);

    it('fails when the README "Tested with" text disagrees', () => {
      const stale = v(upper[0], newest - 1);
      const { files, line } = editedAt('readme', testedWith('i'), `Tested with \`@x402/*\` ${show(lower)} to ${stale}`);
      expect(problemsOf(files)).toContain(`README.md line ${line}: says tested with ${show(lower)} to ${stale}`);
    });

    it('fails when a wrapped README "tested with" line is stale', () => {
      const stale = v(upper[0], newest - 1);
      const { files, line } = editedAt('readme', testedWith('i'), `tested with\n\`@x402/*\` ${show(lower)} to ${stale}`);
      expect(problemsOf(files)).toContain(`README.md line ${line}: says tested with ${show(lower)} to ${stale}`);
    });

    it('fails when a README "tested with" is not in the form the test reads', () => {
      const { files, line } = editedAt('readme', testedWith('i'), `tested with @x402 ${show(lower)} to ${show(top)}`);
      expect(problemsOf(files)).toMatch(new RegExp(`README\\.md line ${line}: ".*" is not of the form "tested with`));
    });

    it('fails when a wrapped README "peer range" is stale', () => {
      const stale = `>=${show(lower)} <${v(upper[0], upper[1] - 2)}`;
      const { files, line } = editedAt('readme', new RegExp(`peer\\s+range\\s+\`${loose(range)}\``, 'i'), `peer\nrange \`${stale}\``);
      expect(problemsOf(files)).toContain(`README.md line ${line}: states peer range "${stale}", package.json has "${range}"`);
    });

    it('fails when the README installs a version outside the range', () => {
      const outside = v(upper[0], newest + 1);
      const files = edited('readme', /(pnpm add @datafund\/swarm-provenance\s+@x402\/fetch)(?=\s)/, `$1@${outside}`);
      expect(problemsOf(files)).toMatch(new RegExp(`README\\.md line \\d+: installs @x402 version "${r(outside)}"`));
    });

    it('fails when the publish.yml comment misses a tested version', () => {
      const files = edited('publishYml', /(# The ci\.yml matrix:[\s\S]*?)\d+\.\d+\.\d+/, '$1');
      expect(problemsOf(files)).toMatch(/publish\.yml line \d+: the comment lists @x402/);
    });

    it('fails when the CLAUDE.md peer range line disagrees', () => {
      const stale = `>=${show(lower)} <${v(upper[0], upper[1] - 2)}`;
      const files = edited('claudeMd', new RegExp(`(peer\\s+range\\s+)\`${loose(range)}\``, 'i'), `$1\`${stale}\``);
      expect(problemsOf(files)).toMatch(new RegExp(`CLAUDE\\.md line \\d+: states peer range "${r(stale)}"`));
    });

    it('fails when the newest CHANGELOG.md section states another range', () => {
      const stale = `>=${show(lower)} <${v(upper[0], upper[1] - 2)}`;
      const { files, line } = editedAt('changelog', new RegExp(`\`${loose(range)}\``), `\`${stale}\``);
      expect(problemsOf(files)).toContain(`CHANGELOG.md line ${line}: states the range "${stale}", package.json has "${range}"`);
    });

    it('checks the range of the release below a pending CHANGELOG.md section without a range', () => {
      const stale = `>=${show(lower)} <${v(upper[0], upper[1] - 2)}`;
      const { files, line } = editedAt('changelog', new RegExp(`\`${loose(range)}\``), `\`${stale}\``);
      const pending = '## Unreleased\n\n- An entry with no range.\n\n';
      const first = /^## /m.exec(files.changelog);
      if (!first) throw new Error('test setup: no "## " section in CHANGELOG.md');
      const withPending = {
        ...files,
        changelog: files.changelog.slice(0, first.index) + pending + files.changelog.slice(first.index),
      };
      expect(problemsOf(withPending)).toContain(
        `CHANGELOG.md line ${line + pending.split('\n').length - 1}: states the range "${stale}", package.json has "${range}"`
      );
    });

    it('ignores the range of a release below the newest section that states one', () => {
      const stale = `>=${show(lower)} <${v(upper[0], upper[1] - 2)}`;
      const first = /^## /m.exec(base.changelog);
      if (!first) throw new Error('test setup: no "## " section in CHANGELOG.md');
      const older = `## 0.0.1\n\n- Peer range \`${stale}\`.\n\n`;
      const sections = base.changelog.slice(first.index);
      const files = { ...base, changelog: `${base.changelog.slice(0, first.index)}${sections}\n${older}` };
      expect(problemsOf(files)).toBe('');
    });

    it('fails when the ci.yml comment names another upper bound', () => {
      const stale = v(upper[0], newest - 1);
      const files = edited('ciYml', /\d+\.\d+\.\d+(\s+is the upper)/, `${stale}$1`);
      expect(problemsOf(files)).toMatch(new RegExp(`ci\\.yml line \\d+: the comment names ${r(stale)} as the upper bound`));
    });
  });
});
