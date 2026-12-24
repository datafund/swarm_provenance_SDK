// Sets each devDependency that is also a peer dependency to its peer range,
// in the package.json of the given directory (default: the current directory).
//
// Used by .github/workflows/range-install.yml (#279) in a throwaway checkout,
// before it installs without the lockfile. The devDependency ranges are wider
// than the peer ranges (for example `@x402/fetch` `^2.5.0` against a peer range
// with an upper bound), so an install from the devDependency ranges could get
// a version that users cannot install with the package. With the peer ranges,
// the install gets the highest versions users can get.
//
// Never run this in a working copy you commit from: it rewrites package.json.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? '.';
const file = join(dir, 'package.json');
const pkg = JSON.parse(readFileSync(file, 'utf8'));
const peers = pkg.peerDependencies ?? {};
const dev = pkg.devDependencies ?? {};

const changed = [];
for (const [name, range] of Object.entries(peers)) {
  if (name in dev && dev[name] !== range) {
    changed.push(`${name}: ${dev[name]} -> ${range}`);
    dev[name] = range;
  }
}

writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(
  changed.length > 0 ? changed.join('\n') : 'No devDependency differs from its peer range.'
);
