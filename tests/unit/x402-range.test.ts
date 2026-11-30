import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Checks that the @x402 versions CI tests match the peer range in package.json
// (#214). The peer range is widened only to tested versions, so:
// - the highest version in the ci.yml payment loop is on the newest minor the
//   range allows (for `<2.33.0`, a 2.32.x);
// - every loop version is inside the range;
// - the range's lower bound is the version the lockfile pins (the ci.yml
//   comment says the lockfile tests the lower bound);
// - the README "Tested with" text, the publish.yml comment, the ci.yml comment
//   and the CLAUDE.md peer range line state the same versions.
// The parsing is strict: text it cannot find is reported, never skipped.

const root = fileURLToPath(new URL('../../', import.meta.url));

interface Files {
  packageJson: string;
  ciYml: string;
  lockfile: string;
  readme: string;
  publishYml: string;
  claudeMd: string;
}

const FILE_NAMES: Record<keyof Files, string> = {
  packageJson: 'package.json',
  ciYml: '.github/workflows/ci.yml',
  lockfile: 'pnpm-lock.yaml',
  readme: 'README.md',
  publishYml: '.github/workflows/publish.yml',
  claudeMd: 'CLAUDE.md',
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

const RANGE = /^>=(\d+\.\d+\.\d+) <(\d+)\.(\d+)\.0$/;
const LOOP_STEP = '      - name: Payment policy across the tested @x402 range\n';
const LOOP_LINE = /^ *for v in ((?:\d+\.\d+\.\d+)(?: \d+\.\d+\.\d+)*); do$/gm;

/** Returns the problems found; an empty list means everything agrees */
function checkX402Range(files: Files): string[] {
  const problems: string[] = [];
  const at = (file: keyof Files, line: number, why: string) =>
    problems.push(`${FILE_NAMES[file]} line ${line}: ${why}`);

  // --- package.json peer range -------------------------------------------
  let pkg: { peerDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(files.packageJson) as typeof pkg;
  } catch (error) {
    return [`package.json: not valid JSON (${String(error)})`];
  }
  const peerLine = (name: string) => {
    const i = files.packageJson.indexOf(`"${name}": ">=`);
    return i < 0 ? 1 : lineAt(files.packageJson, i);
  };
  const fetchRange = pkg.peerDependencies?.['@x402/fetch'];
  const evmRange = pkg.peerDependencies?.['@x402/evm'];
  if (fetchRange === undefined || evmRange === undefined) {
    return ['package.json: peerDependencies must list both @x402/fetch and @x402/evm'];
  }
  if (fetchRange !== evmRange) {
    at('packageJson', peerLine('@x402/evm'), `@x402/evm peer range "${evmRange}" differs from @x402/fetch "${fetchRange}"; they must be equal`);
  }
  const rangeMatch = RANGE.exec(fetchRange);
  if (!rangeMatch) {
    at('packageJson', peerLine('@x402/fetch'), `@x402/fetch peer range "${fetchRange}" is not of the form ">=X.Y.Z <M.N.0"`);
    return problems;
  }
  const lower = parseVersion(rangeMatch[1]!)!;
  const upper: Version = [Number(rangeMatch[2]), Number(rangeMatch[3]), 0];
  if (upper[1] === 0) {
    at('packageJson', peerLine('@x402/fetch'), `the upper bound <${show(upper)} has no known newest minor; use a minor bound such as <${upper[0] - 1}.N.0`);
    return problems;
  }
  if (compare(lower, upper) >= 0) {
    at('packageJson', peerLine('@x402/fetch'), `the peer range "${fetchRange}" is empty`);
    return problems;
  }
  const range = fetchRange;
  const newestMinor: [number, number] = [upper[0], upper[1] - 1];

  // --- ci.yml payment loop -------------------------------------------------
  const stepStart = files.ciYml.indexOf(LOOP_STEP);
  if (stepStart < 0 || files.ciYml.indexOf(LOOP_STEP, stepStart + 1) >= 0) {
    return [
      ...problems,
      `.github/workflows/ci.yml: expected exactly one step "${LOOP_STEP.trim().slice(2)}"`,
    ];
  }
  const afterName = stepStart + LOOP_STEP.length;
  const nextStep = /^ {6}- |^ {2}\S|^\S/m.exec(files.ciYml.slice(afterName));
  const stepText = files.ciYml.slice(stepStart, nextStep ? afterName + nextStep.index : undefined);
  const stepLine = lineAt(files.ciYml, stepStart);
  const allLoops = findAll(files.ciYml, /^ *for v in .*$/gm);
  const loops = findAll(stepText, LOOP_LINE);
  if (allLoops.length !== 1 || loops.length !== 1) {
    at('ciYml', stepLine, `the payment step must contain exactly one line "for v in X.Y.Z ...; do" and the file no other "for v in" line (found ${loops.length} in the step, ${allLoops.length} in the file)`);
    return problems;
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
      const re = new RegExp(`^ {6}'${name.replace('/', '\\/')}':\\n {8}specifier: [^\\n]*\\n {8}version: (\\d+\\.\\d+\\.\\d+)(?:\\(|$)`, 'gm');
      const found = findAll(importer[1]!, re);
      if (found.length !== 1) {
        problems.push(`pnpm-lock.yaml: expected one "${name}" entry with a version in the "." importer, found ${found.length}`);
      } else if (found[0]!.m[1] !== show(lower)) {
        at('lockfile', lineAt(files.lockfile, base) + found[0]!.line - 1, `${name} is locked at ${found[0]!.m[1]}, but the peer range lower bound is ${show(lower)}; the lockfile must test the lower bound`);
      }
    }
  }

  // --- README.md -------------------------------------------------------------
  const tested = findAll(files.readme, /tested with `@x402\/\*` (\d+\.\d+\.\d+) to (\d+\.\d+\.\d+)/gi);
  if (tested.length === 0) {
    problems.push('README.md: no "Tested with `@x402/*` X to Y" text found');
  }
  for (const { m, line } of tested) {
    if (m[1] !== show(lower) || m[2] !== show(top)) {
      at('readme', line, `says tested with ${m[1]} to ${m[2]}; expected ${show(lower)} (peer range lower bound) to ${show(top)} (highest version in the ci.yml loop)`);
    }
  }
  for (const { m, line } of findAll(files.readme, /peer range[^`\n]*`([^`]+)`/gi)) {
    if (m[1] !== range) at('readme', line, `states peer range "${m[1]}", package.json has "${range}"`);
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
  const claude = findAll(files.claudeMd, /^.*Peer range `([^`]+)`.*$/gm);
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

  return problems;
}

describe('@x402 peer range vs the CI test matrix (#214)', () => {
  const real = readRepoFiles();

  it('the repository files agree', () => {
    expect(checkX402Range(real)).toEqual([]);
  });

  /** A copy of the real files with one text replaced; the replacement must apply */
  const edited = (file: keyof Files, from: string | RegExp, to: string): Files => {
    const next = real[file].replace(from, to);
    expect(next, `test setup: "${String(from)}" not found in ${FILE_NAMES[file]}`).not.toBe(real[file]);
    return { ...real, [file]: next };
  };

  const peer = /"@x402\/fetch": ">=[^"]+"/;
  const loop = /for v in [^;]+; do/;

  it('fails when the @x402/fetch and @x402/evm ranges differ', () => {
    const files = edited('packageJson', /"@x402\/evm": ">=[^"]+"/, '"@x402/evm": ">=2.5.0 <2.40.0"');
    expect(checkX402Range(files).join('\n')).toMatch(/package\.json line \d+: @x402\/evm peer range .* differs/);
  });

  it('fails on a peer range it does not understand', () => {
    const files = edited('packageJson', peer, '"@x402/fetch": "^2.5.0"');
    expect(checkX402Range(files).join('\n')).toMatch(/package\.json line \d+: .*not of the form/);
  });

  it('fails when the loop line is missing', () => {
    const files = edited('ciYml', loop, 'for version in 2.23.0; do');
    expect(checkX402Range(files).join('\n')).toMatch(/ci\.yml line \d+: the payment step must contain exactly one line/);
  });

  it('fails when the payment step is missing', () => {
    const files = edited('ciYml', 'Payment policy across the tested @x402 range', 'Payment tests');
    expect(checkX402Range(files).join('\n')).toMatch(/ci\.yml: expected exactly one step/);
  });

  it('fails when the highest loop version is below the newest minor the range allows', () => {
    const files = edited('ciYml', loop, 'for v in 2.23.0 2.30.0; do');
    expect(checkX402Range(files).join('\n')).toMatch(/ci\.yml line \d+: the highest tested version is 2\.30\.0, but the peer range .* allows 2\.32\.x/);
  });

  it('fails when the range is widened past the tested versions', () => {
    const files = edited('packageJson', peer, '"@x402/fetch": ">=2.5.0 <2.40.0"');
    const evm = files.packageJson.replace(/"@x402\/evm": ">=[^"]+"/, '"@x402/evm": ">=2.5.0 <2.40.0"');
    expect(checkX402Range({ ...files, packageJson: evm }).join('\n')).toMatch(/the highest tested version is \d+\.\d+\.\d+, but .* allows 2\.39\.x/);
  });

  it('fails when a loop version is outside the range', () => {
    const files = edited('ciYml', loop, 'for v in 2.23.0 2.32.0 2.33.0; do');
    expect(checkX402Range(files).join('\n')).toMatch(/ci\.yml line \d+: 2\.33\.0 is outside the peer range/);
  });

  it('fails when the lockfile does not pin the lower bound', () => {
    const files = edited('packageJson', /">=2\.5\.0 </g, '">=2.6.0 <');
    const problems = checkX402Range(files).join('\n');
    expect(problems).toMatch(/pnpm-lock\.yaml line \d+: @x402\/fetch is locked at \d+\.\d+\.\d+, but the peer range lower bound is 2\.6\.0/);
    expect(problems).toMatch(/pnpm-lock\.yaml line \d+: @x402\/evm is locked/);
  });

  it('fails when the README "Tested with" text disagrees', () => {
    const files = edited('readme', /(Tested with `@x402\/\*` \S+ to )\d+\.\d+\.\d+/, '$12.30.0');
    expect(checkX402Range(files).join('\n')).toMatch(/README\.md line \d+: says tested with .* to 2\.30\.0/);
  });

  it('fails when the README installs a version outside the range', () => {
    const files = edited('readme', 'pnpm add @datafund/swarm-provenance @x402/fetch @x402/evm', 'pnpm add @datafund/swarm-provenance @x402/fetch@2.40.0 @x402/evm');
    expect(checkX402Range(files).join('\n')).toMatch(/README\.md line \d+: installs @x402 version "2\.40\.0"/);
  });

  it('fails when the publish.yml comment misses a tested version', () => {
    const files = edited('publishYml', /(# The ci\.yml matrix:.*?)\d+\.\d+\.\d+/, '$1');
    expect(checkX402Range(files).join('\n')).toMatch(/publish\.yml line \d+: the comment lists @x402/);
  });

  it('fails when the CLAUDE.md peer range line disagrees', () => {
    const files = edited('claudeMd', /Peer range `[^`]+`/, 'Peer range `>=2.5.0 <2.31.0`');
    expect(checkX402Range(files).join('\n')).toMatch(/CLAUDE\.md line \d+: states peer range ">=2\.5\.0 <2\.31\.0"/);
  });

  it('fails when the ci.yml comment names another upper bound', () => {
    const files = edited('ciYml', /\d+\.\d+\.\d+ is the upper/, '2.30.0 is the upper');
    expect(checkX402Range(files).join('\n')).toMatch(/ci\.yml line \d+: the comment names 2\.30\.0 as the upper bound/);
  });
});
