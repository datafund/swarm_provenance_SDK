# CLAUDE.md - Swarm Provenance SDK

## Overview

TypeScript SDK (`@datafund/swarm-provenance`) for storing and retrieving provenance data via the Swarm Provenance Gateway. First consumer: Fairdrop v3 (React 18 + TS + Vite).

## Architecture

```
Application (Fairdrop, Verity, etc.)
        │
        ├──────────────────────┐
        ▼                      ▼
   ProvenanceClient       ChainClient
   (gateway ops)          (on-chain anchoring)
        │                      │
        ▼                      ▼
   Provenance Gateway     DataProvenance Contract
   (swarm_connect)        (Base Sepolia)
        │
        ▼
     Swarm Network
```

## Gateway API Endpoints

Base URL: `https://provenance-gateway.datafund.io` (default)

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/health` | GET | Health check |
| `/api/v1/notary/info` | GET | Notary service status |
| `/api/v1/pool/status` | GET | Stamp pool status |
| `/api/v1/pool/acquire` | POST | Acquire stamp from pool |
| `/api/v1/data/` | POST | Upload data (owner proof: `X-Owner-Timestamp`, `X-Owner-Signature`) |
| `/api/v1/pricing` | GET | Price quotes for paid operations (`pricing()`), never charged |
| `/api/v1/data/{reference}` | GET | Download data |

## Data Flow

### Upload (default)
1. Content → `toBytes()` conversion
2. Build `ProvenanceMetadata` (base64 data + SHA256 hash + stamp_id: the caller's, or a 64-character placeholder) and refuse it over `maxUploadBytes` (`FILE_TOO_LARGE`, default 10485760: the gateway's `MAX_UPLOAD_SIZE_MB` applies to this JSON, so content up to 7.5 MiB)
3. Acquire stamp from pool (or use provided stampId). The metadata JSON is serialised once in step 2 (raw mode: the document is serialised, then parsed back into the snapshot that is hashed, sent and returned in `result.metadata`), in two parts around the `stamp_id` value (`PreparedUpload`), and the real stamp is filled in: a raw document changed during acquisition is sent as it was hashed, nothing else can be replaced, and the body equals `JSON.stringify(metadata)` (same body as a retry with that stamp)
4. POST metadata as JSON to gateway
5. Gateway uploads to Swarm, returns reference
6. Optionally: notary signs the document

### Upload (raw mode)
1. Content is a JSON object or JSON string — no base64 wrapping
2. Build `DocumentMetadata` (raw JSON data + SHA256 of canonical JSON of data + stamp_id; see Notary Signature Verification)
3. Acquire stamp from pool (or use provided stampId)
4. POST metadata as JSON to gateway
5. Gateway uploads to Swarm, returns reference
6. Use `client.upload(jsonObj, { raw: true })` or `client.upload(jsonStr, { raw: true })`

### Download (both methods, #241)
`download()` and `downloadDocument()` each accept both record formats; the result's `format` says which one the record is.
1. Validate the reference (`checkedReference`: 64 or 128 hex, optional `0x` removed; else `INVALID_INPUT`, no request), then GET it from the gateway
2. Parse the response (`recordOf`: direct, or wrapped under `metadata`). No `data` field or no string `content_hash` = `INVALID_RESPONSE` (#179)
3. Detect the format from the record. Base64: string `data` whose decoded bytes hash to `content_hash` (`base64Content`). Raw: `content_hash` is SHA-256 of the canonical JSON of `data` (lossless, from the response text), or of `JSON.stringify(data)` for SDK 0.6.x uploads (`documentHashText`). A raw document can be a JSON string, so string `data` can be either; `downloadDocument()` tries raw first (as before #241), `download()` base64 first. Both cannot match. Neither = `CONTENT_HASH_MISMATCH`. Self-consistency only: hash and data come from the same response, so this does not bind the data to the reference (#123)
4. If signed, verify signatures against notary address (same `data_hash` for both formats)
5. `download()` returns `file` (base64: decoded bytes; raw: UTF-8 bytes of the JSON text `content_hash` covers, so `sha256(file) === content_hash` always) and, for raw, `document` and `DocumentMetadata`. `downloadDocument()` returns `document` = `data` (base64: the string as stored) and, for base64, `file` = decoded bytes
6. Only the SDK accepts the 0.6.x `JSON.stringify` hash; the CLI does not

## Chain Write Safety (#115-#118)

- `const target = await this.ensureWriteTarget()` in every write method, after local validation and before any network call; `sendAndWait(data, expected, target)` requires that token, so a new write method cannot skip the check. `ensureWriteTarget()`: RPC `getChainId()` and contract `getBytecode()` once per client (cached; retried after a failure), signer `getChainId()` every write (`switchChain()` if the signer has it, one shared request at a time; chain details for adding an unknown chain only for built-in presets). Mismatch or declined switch → `ChainConfigurationError`; signer unreachable → `ChainConnectionError`; nothing sent.
- `sendAndWait(data, { event, count })`: success requires `count` logs of `event` emitted by `contractAddress`, decoded with the embedded ABI (verified against live Base Sepolia logs). Event per write: anchor/anchorFor/batchAnchor `DataRegistered`, recordAccess `DataAccessed`, recordTransformation `DataTransformed`, mergeTransform `DataMerged`, setDataStatus `DataStatusChanged`, transferOwnership `DataOwnershipTransferred`, setDelegate `DelegateAuthorized`, setStorageRef `StorageRefLinked`.
- Pre-checks only proceed on `DataNotRegisteredError`; any other read error is thrown.
- Write input checks (#123, `validation.ts`), all before `ensureWriteTarget()`: zero data/source hash, data type non-empty after trimming (stricter than the contract, which accepts whitespace-only; same rule for every method) and ≤ 64 UTF-8 bytes, description 1-256 bytes, storageRef ≠ data hash and not 128-hex, no duplicates within one call, new hash not a merge source, status 0-2, non-zero owner/new owner/delegate, non-zero storageRef in `setStorageRef` (contract source: 'Invalid storage ref'). Addresses go through `normalizeAddress()` (viem's rules: lowercase as is, all-uppercase lowercased because viem rejects it, mixed case must match `getAddress()`), and the normalized form is what reaches viem and what results echo (`owner`, `newOwner`, `delegate`). `batchSetDataStatus` refuses a hash repeated with the status its previous entry in the batch sets ("Status unchanged"); `[h:1, h:2]` is allowed. After `ensureWriteTarget()` and before sending: `transferOwnership`, `setDelegate` and `anchorFor` refuse the signer's own address ("Already the owner", "Cannot delegate to self", "Not authorized delegate"). The class (i)/(ii) split of every reachable contract revert is in the PR #160 summary: only reverts that hold whatever the chain state are checked locally. Only rules whose revert reason was confirmed by `eth_call` against the deployed Base Sepolia contract were added; the deployed contract accepts a zero new hash in `recordTransformation` and a zero `storageRef` (= none), so those are not refused.
- `DataAlreadyRegisteredError.ownedBySigner` (#123): on-chain owner vs `signer.getAddress()`, case-insensitive; `undefined` when the owner could not be read.
- All chain error text goes through `rpcErrorMessage()` (drops viem URL/body sections, redacts URLs).
- Send retries (`sendWithRetry`) only on "nonce too low/high". "replacement underpriced" and "already known" are not retried and say the tx may still confirm (#123). "Already known" is recognised in one place, `isAlreadyKnown()` / `ALREADY_KNOWN` in `chain/errors.ts` (geth "already known", Nethermind "AlreadyKnown", "already imported", "known transaction" at the start; word-anchored), used by both `ChainClient` and `fromPrivateKey`. `fromPrivateKey` runs viem's local-account send steps itself (`prepareTransactionRequest` → `account.signTransaction` → `sendRawTransaction`, errors wrapped with `getTransactionError`) so that on "already known" it returns `keccak256(signed tx)`; viem would map that answer to `NonceTooLowError`. `tests/unit/chain/signer-private-key.test.ts` drives it against a stubbed JSON-RPC endpoint with a generated key.

## Notary Signature Verification

Scheme (gateway `app/services/provenance.py` + `signing.py`): `data_hash = sha256(canonical JSON of data)`, message `"{data_hash}|{timestamp}"`, EIP-191 personal_sign by the notary key; signature hex may lack `0x`.

- `src/notary.ts` fails closed: only `type: 'notary'`, `hashed_fields: ['data']` and format `{data_hash}|{timestamp}` are accepted (an arbitrary format string would let a forger point at any message the notary ever signed). Valid only if the signature recovers (low-s) to the expected signer and the declared signer matches. No expected signer = invalid.
- Expected signer: `DownloadOptions.notaryAddress` (validated; malformed throws `INVALID_INPUT`), else the gateway's `/notary/info` address, fetched once per client (`verification.expectedSignerSource`).
- `verified` = `anyValid`: at least one valid signature by the expected notary (the gateway appends its signature to uploader-supplied ones). `allValid` is still returned by `verifyAllSignatures`.
- Canonical JSON (`src/canonical-json.ts`) = Python `json.dumps(sort_keys=True, separators=(',',':'))`: code-point key order, `\uXXXX` escapes, Python float repr, exact big ints. Downloads canonicalise the response *text* losslessly; parsed values lose `2.0` and big ints.
- Fixtures in `tests/fixtures/notary/` are produced by the gateway's own code (`generate.py`); regenerate them, never hand-edit.

## Type System

```
ProvenanceMetadata
├── data: string (base64)
├── content_hash: string (SHA256 hex)
├── stamp_id: string
├── provenance_standard?: string
└── encryption?: string

DocumentMetadata (raw JSON uploads)
├── data: Record<string, unknown> (raw JSON, not base64)
├── content_hash: string (SHA256 of canonical JSON of data)
├── stamp_id: string
├── provenance_standard?: string
└── encryption?: string

NotarySignature
├── type: string ('notary')
├── signer: string (0x address)
├── timestamp: string (ISO 8601)
├── data_hash: string (SHA256 of hashed_fields)
├── signature: string
├── hashed_fields: string[]
└── signed_message_format: string

SignedDocument
├── metadata: ProvenanceMetadata
└── signatures: NotarySignature[]
```

## Module Structure

```
src/
├── index.ts      # Public API exports
├── client.ts     # ProvenanceClient class
├── types.ts      # TypeScript interfaces
├── errors.ts     # Error class hierarchy
├── metadata.ts   # Metadata builder/parser
├── notary.ts     # Signature verification
├── utils.ts      # SHA256, base64, helpers
├── canonical-json.ts # Python-compatible canonical JSON (lossless parser)
└── chain/        # Blockchain anchoring (sub-path: ./chain)
    ├── index.ts      # Public exports for @datafund/swarm-provenance/chain (Node)
    ├── browser.ts    # Same exports minus fromPrivateKey ("browser" condition)
    ├── client.ts     # ChainClient class
    ├── contract.ts   # ABI encode/decode via viem
    ├── types.ts      # Chain types (ChainProvenanceRecord, AnchorResult, etc.)
    ├── errors.ts     # ChainError hierarchy (extends ProvenanceError)
    ├── abi.ts        # Embedded DataProvenance contract ABI
    ├── constants.ts  # Chain presets (Base Sepolia, Base mainnet)
    ├── signer.ts     # ChainSigner interface + factory helpers
    └── validation.ts # Hash normalization, input validation (contract limits confirmed by eth_call on Base Sepolia, #123)
```

## Testing Strategy

- **Unit tests** (`tests/unit/`): Mock fetch, test each module in isolation
- **Integration tests** (`tests/integration/`): Real gateway, full round-trips
- **E2E tests** (`examples/web-app/e2e/`): Playwright browser tests (11 tests)

Run unit tests: `pnpm test`
Run integration tests: `pnpm test:integration`
Run e2e tests: `cd examples/web-app && pnpm test`

## Demo App

Reference React app at `examples/web-app/`:

```bash
cd examples/web-app
pnpm install
pnpm dev          # Start dev server at http://localhost:5173
pnpm test         # Run Playwright e2e tests
```

Features: upload text/files, download by reference, notary signing, metadata display.

## Dependencies

- `@noble/hashes` - SHA256, keccak (same as Fairdrop v3)
- `@noble/curves` - secp256k1 recovery for notary signatures
- `viem` - Optional peer dependency for blockchain anchoring (`./chain` entry point)
- `@x402/fetch` - Optional peer dependency for x402 payment mode
- `@x402/evm` - Optional peer dependency for x402 EVM payment signing

## Build Output

Main entry (`@datafund/swarm-provenance`):
- ESM: `dist/index.js`
- CJS: `dist/index.cjs`
- Types: `dist/index.d.ts`

Chain entry (`@datafund/swarm-provenance/chain`):
- ESM: `dist/chain/index.js`
- CJS: `dist/chain/index.cjs`
- Types: `dist/chain/index.d.ts`
- Browser (`browser` export condition, listed first; #123): `dist/chain/browser.{js,cjs,d.ts,d.cts}` from `src/chain/browser.ts`, the same exports minus `fromPrivateKey`. `src/chain/index.ts` and `browser.ts` keep explicit export lists; `tests/unit/build/browser-entry.test.ts` checks they differ only by `fromPrivateKey`. The browser types come from a second tsup config (`dts: { only: true }`): one declaration build over both entries would put the shared declarations in `browser.d.ts` and re-export `fromPrivateKey` from it under a generated alias.

Built with tsup for dual ESM/CJS output. viem is externalized. `tsup.config.ts` has two configs that tsup builds concurrently, so neither uses `clean`; `pnpm build` deletes `dist/` before running tsup. The viem require guard (#99) is applied to both `dist/chain/index.cjs` and `dist/chain/browser.cjs`.

Each entry is its own bundle (`splitting: false`), so the chain entries carry their own copy of `ProvenanceError`. `instanceof ProvenanceError` still matches across entries through a `Symbol.for` brand checked in `ProvenanceError[Symbol.hasInstance]` (base class only; subclasses match by prototype). `scripts/verify-dist-instanceof.mjs` checks this on the built dist in CI "Verify dist" (#205). Do not switch to `splitting: true`: `require('viem')` would move into a hashed chunk and the viem guard and the dist checks would no longer find it.

## Dev Commands

```bash
pnpm install        # Install dependencies
pnpm build          # Build dist/
pnpm test           # Run unit tests
pnpm test:watch     # Watch mode
pnpm test:integration  # Integration tests (requires gateway)
pnpm typecheck      # TypeScript check
pnpm lint           # ESLint
pnpm format         # Prettier
```

## Git Workflow & Releases

### Branching

- **`main`** — Protected. Requires a pull request (0 approving reviews), enforced for admins. No direct pushes, no force pushes. No required status checks.
- **`development`** — Integration branch. All feature work merges here first.
- **Feature branches** — Created from `development`: `feature/<name>`, `fix/<name>`, `chore/<name>`.

### Flow

1. Create feature branch from `development`
2. Do work, commit, push, create PR to `development`
3. Merge to `development` after CI passes
4. When ready to release: bump version in `package.json`, add the version's entry to `CHANGELOG.md`, create PR from `development` → `main`
5. After merge to `main`, CI auto-publishes to npm and creates a git tag (if the commit is still the tip of `main`; see Releasing)

A new user-facing feature also updates the docs hub README ([datafund/provenance](https://github.com/datafund/provenance)) and the dataprovenance.app docs page (`src/pages/docs.astro` in [datafund/dataprovenance-app](https://github.com/datafund/dataprovenance-app)).

### Releasing to npm

Publishing is automated via `.github/workflows/publish.yml`:
- Triggers on push to `main`
- Runs the full `ci.yml` matrix first (it calls `ci.yml` through `workflow_call`). The publish job needs it to pass for that commit.
- Runs the secret scan (`secret-scan.yml`, also through `workflow_call`) on the pushed range. The publish job needs it to pass for that commit.
- Only one publish job runs at a time (job-level concurrency group `npm-publish`). The group does not keep push order: a publish job joins it only after its own matrix and scan finish.
- Checks if `package.json` version is already published
- If the version is new: runs tests on Node 24, builds, and then publishes to npm and tags `vX.Y.Z` only if the commit is still the tip of `main` (`git ls-remote origin refs/heads/main`, right before `npm publish`). If a different commit is on `main` (normally a newer one), the job skips publish and tag with a warning and a line in the run summary: that commit's own run should publish. So an older push that reaches the group late cannot move npm `latest` back (#188). If the tip cannot be read, the job fails; re-run that run, and it publishes if its commit is still the tip.
- If the version is already published but its tag `vX.Y.Z` is missing on origin (for example, the tag push failed after `npm publish`), the job pushes the tag, but only if the commit is the tip of `main`. It never publishes again. The tag then points at the tip commit, which can be a later commit with the same version as the one that published. If origin cannot be read, the job fails. The workflow cannot fix one case: a version published, its tag push failed, and then a commit with a different version became the tip. The workflow never creates that `vX.Y.Z` tag. Push it by hand: `git tag vX.Y.Z <publishing commit> && git push origin vX.Y.Z`. The repository has no tag rulesets today.
- A version that already published is not affected by the tip check.
- Re-running a run whose commit is no longer the tip of `main` skips publish and tag. Three points apply:
  - A re-run uses the workflow file of its own commit, so a run from before this change has no tip check. Do not re-run such a run: it could publish its version and move `latest` back.
  - GitHub allows a re-run only up to 30 days after the run.
  - A re-run's publish job joins the `npm-publish` group, so it can cancel the tip commit's pending job (see the cancel case below).
- If `main` is force-moved back to an older commit, that push starts a run and the older commit is now the tip, so an unpublished version there publishes and moves `latest` back. This is the same accepted limit as a lower version (see below). Branch protection disables force pushes to `main` today, so this case needs a protection change first.
- A superseded version is never published, even when both commits pass, if the newer commit is pushed before the older commit's tip-check step runs. Example: commit A sets 0.7.0, commit B sets 0.7.1, and B is pushed before A's tip-check step runs. Then 0.7.0 never reaches npm. If A's tip-check step runs first, 0.7.0 publishes. A later commit with the same version publishes that version, from its own code.
- If the newer commit's own run fails its checks, and that commit was pushed before the older commit's tip-check step ran, nothing publishes. A fix merged to `main` then publishes the version in its `package.json`. If the failure was flaky, re-run the failed run instead.
- If the newer commit was pushed before the older commit's tip-check step ran, and its push starts no workflow run (a skip marker in the commit message: `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` or `skip-checks: true`; or a push made with `GITHUB_TOKEN`), nothing publishes: the older run skips because it is not the tip. `publish.yml` has no `workflow_dispatch`, so the tip commit has no run to re-run, and pushing the same SHA again starts nothing. The only recovery is a new commit that a user merges to `main` through a pull request, without a skip marker. For example, push an empty commit to a branch cut from `main` and merge it to `main` by pull request with a merge commit (not squash or rebase). A merge commit always creates a new commit on `main`. A `development` → `main` pull request also works, but it also releases what is on `development`. Branch protection rejects a direct push to `main`. A merge in the GitHub interface counts as a user push and starts `publish.yml`.
- By default, GitHub keeps at most one pending job per group. A job that joins later cancels the pending one, by queue order, not by commit. So the tip commit's pending job can be cancelled by an older commit's job, which the tip check then skips, and nothing publishes. If the tip commit's publish run was cancelled, re-run it; this is safe because of the tip check. A re-run works only within GitHub's 30-day re-run window. After that, the only recovery is a new commit that a user merges to `main` through a pull request, without a skip marker (see the no-run case above). `queue: max` would prevent this case. It is not used because GitHub accepting the key is not checked on a real run, and an invalid `publish.yml` would stop both publishing and the secret scan of pushes to `main` (#187).
- There is no npm version comparison. If the tip of `main` sets an unpublished version lower than `latest` (for example a 0.6.2 hotfix after 0.7.0), that version publishes and moves `latest` back. The workflow cannot publish such a hotfix under a tag other than `latest`.
- If version unchanged: skips publish (safe for non-release merges), and pushes the tag only if it is missing and the commit is the tip of `main` (see above)

#### npm authentication

`publish.yml` publishes with npm trusted publishing (OIDC). There is no npm token in the repository.
- The publish job has `id-token: write` and runs `npm publish --access public --provenance` on Node 24 (npm 11).
- npm accepts the publish because the package `@datafund/swarm-provenance` trusts this repository's `.github/workflows/publish.yml` on npmjs.com (package settings, trusted publisher).
- Evidence: 0.6.1 on npm shows `_npmUser` "GitHub Actions <npm-oidc-no-reply@github.com>", and its SLSA provenance names `.github/workflows/publish.yml`, `refs/heads/main` of `datafund/swarm_provenance_SDK` (`npm view @datafund/swarm-provenance@0.6.1 dist.attestations` gives the attestations URL; the workflow path and ref are in the base64 DSSE payload of the SLSA attestation at that URL).
- Keep three settings in `publish.yml`, found when publishing was first set up (April 2026): Node 24 (Node 22's npm 10 has no trusted publishing, which needs npm 11.5 or later, and upgrading npm on the Node 22.22.2 runner failed); no `registry-url` in `actions/setup-node` (with it, setup-node writes an npm config that sends `NODE_AUTH_TOKEN`, a placeholder unless set, instead of the OIDC token, and the publish failed); and `npm publish`, not `pnpm publish`.
- If the workflow file or the repository is renamed, update the trusted publisher on npmjs.com first. Otherwise the publish step fails with an authentication error, and nothing is published.
- npm maintainers of the package (`npm view @datafund/swarm-provenance maintainers`) can change that setting and deprecate versions. Deprecation is manual (see below); the workflow never does it.

To release a new version:
1. On `development`, bump version: edit `package.json` `"version"` field
2. Commit: `chore: bump version to X.Y.Z`
3. Add the version's entry to `CHANGELOG.md`: what changed for users, with issue numbers, and any open release-gate items. Check every entry against the code at the head of `development` and at the previous tag (`git show vX.Y.Z:<path>`), including entries written before later pull requests changed the same code.
4. Before the release pull request, check:
   - CI passes on the head of `development`.
   - `pnpm test` passes in a `node:18` container (`docker run --rm -v "$PWD:/repo:ro" node:18 bash -c "corepack enable; cp -r /repo /tmp/w && cd /tmp/w && rm -rf node_modules && pnpm install --frozen-lockfile && pnpm test"`). CI tests Node 18, and a local run on a newer Node can pass while Node 18 fails.
   - The version is not on npm yet (`npm view @datafund/swarm-provenance versions`), and its tag does not exist (`git ls-remote --tags origin vX.Y.Z`).
5. Create PR `development` → `main`, and merge it with a merge commit.
6. After merge, npm publish happens automatically (if the commit is still the tip of `main`; see Releasing). Then check:
   - the "Publish to npm" run for the merge commit passed;
   - `npm view @datafund/swarm-provenance version` shows the new version, and `npm view @datafund/swarm-provenance@X.Y.Z dist.attestations` shows its provenance;
   - `git ls-remote --tags origin vX.Y.Z` shows the tag.
7. If an older version must not be used any more, deprecate it by hand with a maintainer's npm login: `npm deprecate @datafund/swarm-provenance@X.Y.Z "<reason and the version to upgrade to>"`.

### CI

- `.github/workflows/ci.yml` — Runs on all PRs to `main`/`development` and on pushes to `development`. On a push to `main`, `publish.yml` calls it, so the matrix runs once and gates the publish.
- Matrix: Node 18.x + 20.x
- Steps: typecheck → lint → test → build → verify dist → verify viem guard (CJS chain entry with viem present, absent, and bundled by tsup's esbuild)
- `actionlint` job (in `ci.yml`): lints all workflow files, including their run scripts through shellcheck, and fails on any finding. actionlint 1.7.12 and shellcheck 0.11.0 run as pinned, checksum-verified release binaries. Check locally with `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.12`.
- `.github/workflows/secret-scan.yml` — gitleaks scan of new commits. Runs on all PRs, on pushes to `development` and by hand. On a push to `main`, `publish.yml` calls it, so the scan runs once and gates the publish.
- Pushes to `main` are scanned only inside the "Publish to npm" workflow. If that workflow is disabled or its file is invalid, pushes to `main` are not scanned.

## Gateway URLs

| Environment | URL |
|-------------|-----|
| Production (default) | `https://provenance-gateway.datafund.io` |
| Dev | `https://provenance-gateway.dev.datafund.io` |
| Local | `http://localhost:8000` (swarm_connect) |

## Payment Modes (x402)

The gateway supports the x402 payment protocol for paid access with higher rate limits.

| Mode | Config | Behavior |
|------|--------|----------|
| Free (default) | `payment: 'free'` | Sends `X-Payment-Mode: free` header. Rate-limited (3 req/min). |
| None | `payment: 'none'` | No payment header. Gets raw 402 responses. |
| x402 paid | `payment: { wallet, maxAmount?, ... }` | Writes paid in USDC via `@x402/fetch`, within the payment policy. Reads use the free tier (rate-limited) unless `payForReads`. Pool acquisition is not paid unless `payForPool`. |

**Dependencies for x402 mode**: `@x402/fetch` and `@x402/evm` (optional peer deps, dynamically imported). Peer range `>=2.5.0 <2.33.0`: the lockfile tests the lower bound, a CI step re-runs the payment tests on 2.23.0 (first with the $1 spend cap), 2.28.0, 2.29.0, 2.30.0, 2.31.0 and 2.32.0 (#208, #214). Widen only after testing a newer version there. `tests/unit/x402-range.test.ts` fails when the CI loop, the peer range, the lockfile, the README "Tested with" line, the publish.yml comment or this line disagree.

**Payment policy** (`src/payment.ts`, #106/#107/#110): the SDK's inner fetch (under `wrapFetchWithPayment`) reads every 402 first, refuses options outside the policy (`maxAmount`, USDC asset, its EIP-712 domain in `extra.name`/`extra.version` (#143: `NETWORKS` domain, or `assetDomain`, required with a custom `asset`; exact strings, missing is refused), `payTo`, `maxTimeoutSeconds`, scheme `exact`, EIP-3009 only, `onBeforePayment`) with `PaymentRefusedError`, and narrows `accepts` to the one approved option. `onBeforePaymentCreation` re-checks the library's selection before signing. On 2.23+ `setSpendControls` is aligned with `maxAmount`. Reads use the free tier unless `payForReads`. Pool acquisition (#109) goes through plain fetch, without the free-tier header (the gateway ignores it there), unless `payForPool` (`fetch()` option `payable: false`): once the shared daily allowance is spent the pool answers 402 where a payment bypasses it, else 429, both with `DAILY_STAMP_ALLOWANCE_EXHAUSTED`, and the 429 must stay a `StampError`, not a free-tier `PaymentRateLimitError`; and `acquireWithKey()` turns an unpaid 402 into a `StampError` that keeps the gateway's code (fallback `PAYMENT_REQUIRED`) and names `payForPool`. `createX402Transport()` sets up once and hands out `fetchFor(state)` per request attempt: a fresh x402 client whose hooks, and the SDK's inner fetch, record into that attempt's `PaymentAttemptState` (`paid` only when a payment header goes out with a live signal; `refusal`; `creationFailure`). `requestFailure()` classifies errors from that state, never from error text. Paid attempts are never retried and their errors carry `payment`; unpaid attempts retry normally. Exception (#102): paid writes carry an `Idempotency-Key` (one per logical operation: `upload()` passes one key to both the pool acquisition and the upload; `operationKey()` validates a caller's key), and a paid attempt answered `IDEMPOTENCY_KEY_IN_PROGRESS` (409) or `IDEMPOTENCY_UNAVAILABLE` (503) is retried with the same key and a new authorization, at most `MAX_IDEMPOTENT_RETRIES` (3 signatures per request). Retry advice is added at the operation level (`withRetryHint`): `upload()` names the key and the stamp (the gateway hashes the query, `stamp_id` included), `acquireStamp()` the key; none for the stop codes or REUSED/INVALID. The gateway's `X-Payment-Transaction: unknown` placeholder is dropped. `policePaymentRequired` reads the `PAYMENT-REQUIRED` header first (as `@x402/core` does: header, else a v1 body), then the 402's top-level x402 body before the deprecated `detail` copy (#112). `decodePaymentHeader()` (`payment.ts`) decodes every x402 header: at most `MAX_PAYMENT_HEADER_CHARS` (8192, the MCP cap), base64 of a JSON object, else undefined; an unreadable `PAYMENT-REQUIRED` is deleted before the library sees it, so the library pays from the body (#209). Refusal messages (#217): every gateway value is validated before it is shown, as `describePrice` does (`shownNetwork` through `networkName()` as a validator only, printed as offered; `shownAddress` through `isAddress()`; `shownAmount` 1-`MAX_AMOUNT_DIGITS` digits; `shownLabel` for scheme, EIP-712 name/version and transfer method: a finite number or an ASCII string of at most 64 characters starting with a letter or digit, of letters, digits, space, `.`, `_`, `-`, `(` and `)`), else `?`. An empty asset or payTo is `(none)` in a reason and `?` in the summary and the wallet-rejection message. `refusedMessage()` caps a policy refusal (summary or re-check) at `MAX_ERROR_TEXT` (`capText`, both now in `utils.ts`), keeping the `Payment refused before signing: ` prefix and the #226 hint whole; the wallet-rejection message (prefix `Payment refused: `) is capped too. `withRetryHint()`'s paid-pool-stamp note is appended after the cap (#216). `error.refusals[].request` and the `onBeforePayment` argument still hold raw gateway values. `requestFailure()` maps a wallet rejection (code 4001 / `UserRejectedRequestError` / ethers v6 `ACTION_REJECTED`, cause chain included; #166) to `PaymentRefusedError`. Receipt (#111): `onBeforePaymentCreation` records the requirement it clears in `state.approved`, and `paidResponses` keeps it with the key. `receiptOf()` puts a `PaymentReceipt` on paid results (`payment` on upload results and `AcquiredStamp`; `stampPayment` for the pool stamp an `upload()` paid for): transaction, network and payer from `X-Payment-Transaction` and the decoded `PAYMENT-RESPONSE`, else `X-PAYMENT-RESPONSE` (D4, as `@x402/core`: the first non-empty header decides, so an empty `PAYMENT-RESPONSE` falls through), and `amount` (atomic units), `amountDecimal` and `asset` from what was signed, never from the gateway. A paid response with `X-Payment-Mode: free-tier` or a receipt with `success: false` gets no `payment`. `network` (receipt and `error.payment`) is always the x402 v1 name (#159, `networkName()`: the policy's v2/v1 pair, then `NETWORKS`); a receipt network with no v1 name or a malformed one is replaced by the signed network's. CAIP-2 comes with v1's removal (#210). `paymentAttempt()` adds network, payer and amount to `error.payment` only when a receipt header decodes; `handleError()` takes a missing transaction from the body (`detail.transaction` or top-level `transaction`, the shape of the gateway's `_paid_request_crashed`). An `upload()` that fails after a pool acquisition sets `error.stampId` and, if the stamp was paid for, `error.stampPayment`, without setting `error.payment` on a request that did not pay; `withRetryHint()` then says to reuse the stamp. `Idempotent-Replayed: true` (Node only, not CORS-exposed) sets `replayed`: the transaction is the first attempt's, the amount the retry's unsettled authorization. `tests/unit/payment-receipt.test.ts` covers it. The three stop codes map to `PaymentOutcomeError` in `handleError()` (`PAYMENT_OUTCOMES`). Attempts that may pay use `paidTimeout`. `tests/unit/idempotency.test.ts` drives this against a stubbed gateway. The client timeout bounds the whole attempt, including `onBeforePayment` and wallet signing (`untilAborted`). The policy checks the network configured for the 402's x402 version, and the amount field that version signs. `maxAmount` defaults only on Base Sepolia test USDC. `tests/unit/x402-policy.test.ts` drives the real libraries against a stubbed gateway.

**Setup**:
```typescript
import { createWalletClient, http, publicActions } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const wallet = createWalletClient({
  // server only; check the variable is set before casting (see README)
  account: privateKeyToAccount(process.env.PAYER_PRIVATE_KEY as `0x${string}`),
  chain: baseSepolia,
  transport: http(),
}).extend(publicActions);

const client = new ProvenanceClient({ payment: { wallet } });
```

Never hard-code keys in examples, and never use a raw key in browser code: browsers use an injected wallet (`custom(window.ethereum)`), see README "x402 Payment Mode".

The `PaymentWallet` type requires `signTypedData` and `readContract`, plus an address: top-level `address`, or `account.address` as on viem's `WalletClient.extend(publicActions)`. A wallet with neither does not typecheck (`tests/unit/payment-wallet-types.test.ts`). `@x402/evm`'s `toClientEvmSigner()` also fits.

**Pricing** (#124): `pricing()` → `GET /api/v1/pricing?size=&depth=&duration_hours=&upload_bytes=&mb=`, sending only the options set. It maps snake_case to camelCase (`toPriceQuote`). With x402 off the gateway answers only `{x402_enabled:false, quotes:{}}` (swarm_connect `app/api/endpoints/pricing.py`), so every other field is optional. `price_usd` is a number. The amount is `amount` (D8, swarm_connect#602) or the deprecated `max_amount_required`, at least one set, each an integer string of 1-78 digits (`ATOMIC_AMOUNT`), equal when both are sent; `PriceQuote.amount` and the deprecated `maxAmountRequired` both get it. Errors go through `handleError()` unchanged: 422 `FILE_TOO_LARGE` / `TOPUP_TOO_LARGE` / validation, 503 `PRICING_UNAVAILABLE` (retried as a transient error first). `tests/unit/pricing.test.ts`.

**Owner proof** (#124; gateway `app/services/signed_auth.py`, `app/api/endpoints/data.py` `_check_stamp_access`): `UploadOptions.ownerSigner` (`OwnerSigner` = `{ signMessage({ message }) }`; a viem `WalletClient` or `LocalAccount` fits, so the x402 wallet works) signs `ownerProofMessage(stampId, ts)` = `swarm-connect-owner-upload:<stampId lowercase>:<unix s>` (EIP-191). The SDK sends it as `X-Owner-Signature` and `X-Owner-Timestamp`, with `X-Payment-Mode: free`. `postMetadata()` passes two additive `fetch()` options. `unpaid` forces the free tier, so the upload uses no paying transport and sends no Idempotency-Key, even in x402 mode. Reason: the gateway checks the free opt-in before a payment header, so a paid retry carrying `X-Payment-Mode: free` would get the same 402. `attemptHeaders` is called before every attempt, after the attempt timer starts and inside `untilAborted`, so signing is bounded. Attempts with `attemptHeaders` use `paidTimeout`, because a person may be approving a wallet prompt. A timeout while making the headers is `TIMEOUT`. `AttemptHeaders.timeoutMessage()` says whether the attempt was waiting for the clock (a burst beyond the 30 s lead; the signer was never called) or for the owner-proof signature. The timestamp is reserved before the wallet prompt. With a `paidTimeout` above about 270 s, a slow approval can be refused as stale; the README advises at most 270000 ms, and the code does not enforce it. The gateway accepts a proof once (keyed on message|signer), and ECDSA signing is deterministic. So `reserveOwnerProofTimestamp()` keeps the last timestamp per client in `ownerProofTimestamps`, keyed by lowercase stamp id and signer address (when the signer exposes `address` or `account.address`). It reserves the next timestamp synchronously, so sequential and concurrent uploads never share one. Once a timestamp would be more than `OWNER_PROOF_MAX_LEAD_S` (30 s) ahead of the clock, it waits, bounded by the attempt signal; the gateway refuses more than 300 s ahead. Separate clients do not share this state. `unpaid` requests count as free tier in every payment mode, `'none'` included, so a 429 throws `PaymentRateLimitError` without retrying. Gateway rules: a ±300 s window (`DEBUG_SIG_MAX_AGE_SECONDS`), no proof signed before the gateway process started, a proof examined only when the x402 payer alone is not allowed, and no checks at all with x402 off. The route accepts `stamp_id` only as 64 hex characters without 0x; `assertOwnerProofOptions()` checks that before signing (`INVALID_INPUT`). It also refuses `ownerSigner` combined with `idempotencyKey`, and `upload()` generates no key for an owner-proof upload. A signer failure, or a return value that is not 0x-prefixed hex, is `OWNER_PROOF_FAILED`. A free-tier 429 on an owner-proof upload gets owner-proof advice: wait for Retry-After, or pay without `ownerSigner`. 401 `OWNER_PROOF_INVALID` and 403 `STAMP_OWNERSHIP_DENIED` arrive as `GatewayConnectionError` (`NotaryError` with `sign: 'notary'`). The proof is a bearer credential: never put it in an error message or a log. The SDK has no manifest upload, so there is no owner proof for `/data/manifest`. `tests/unit/owner-proof.test.ts`.

## Related Projects

- `swarm_connect` - Gateway server (Python/FastAPI)
- `swarm_provenance_CLI` - CLI tool (Python)
- `swarm_provenance_mcp` - MCP server
- `fairdrop-v3` - First consumer of this SDK

## Error Codes

| Code | Error Class | Meaning |
|------|-------------|---------|
| `TIMEOUT` | GatewayConnectionError | Request timed out |
| `CONNECTION_FAILED` | GatewayConnectionError | Network error |
| `CONTENT_HASH_MISMATCH` | ProvenanceError | Downloaded content doesn't match hash |
| `POOL_EXHAUSTED` | StampError | Stamp pool is empty, no stamps available |
| `NOTARY_NOT_ENABLED` | NotaryError | Notary service disabled |
| `NOT_IMPLEMENTED` | VerificationError | Feature not yet implemented |
| `CHAIN_CONFIGURATION` | ChainConfigurationError | Missing viem, invalid chain config, invalid private key or empty rpcUrl (`fromPrivateKey`), refused `eth_requestAccounts` or a first account that is not an address (`fromEip1193Provider`); no `cause` for the last two (viem's key error prints the key, a wallet error can carry an RPC URL) |
| `CHAIN_CONNECTION` | ChainConnectionError | RPC unreachable (messages are URL-redacted via `rpcErrorMessage`); signer `getChainId()` failed (`ensureWriteTarget()`, every error wrapped) or `getAddress()` failed (`signerAddress()`, an SDK error passes through). Neither keeps a `cause`: only SDK errors are kept as cause (#118) |
| `CHAIN_CONNECTION` | ReceiptTimeoutError (subclass) | Tx sent, no receipt; has `txHash` and `expected`: resume with `waitForTransaction(e.txHash, e.expected)` |
| `CHAIN_TRANSACTION` | ChainTransactionError | Tx reverted, out of gas, or no expected contract event in the receipt (`.originalError` non-enumerable) |
| `CHAIN_VALIDATION` | ChainValidationError | Bad hash format, invalid input |
| `DATA_NOT_REGISTERED` | DataNotRegisteredError | Hash not found on-chain |
| `SIGNER_REQUIRED` | SignerRequiredError | Write op without signer |
| `PAYMENT_CONFIGURATION` | PaymentConfigurationError | Missing @x402 packages or invalid wallet |
| `INVALID_INPUT` | ProvenanceError | Raw mode content is not valid JSON or plain object, or JSON cannot represent it (`notJsonError()`, original as `cause`; also `buildDocumentMetadata`, `computeNotaryDataHash`); `parseMetadata()` input; invalid base64 in browsers (`base64ToBytes`); unreadable Blob/File in `upload()` (`readBlob()`, read error as `cause`); `ownerSigner` without a 64-hex `stampId`, or with `idempotencyKey` |
| `OWNER_PROOF_FAILED` | ProvenanceError | `ownerSigner.signMessage` failed or returned no 0x-prefixed hex; nothing sent |
| `OWNER_PROOF_INVALID` | GatewayConnectionError (401) | Owner proof missing, stale, already used or not a valid signature |
| `STAMP_OWNERSHIP_DENIED` | GatewayConnectionError (403) | Uploader (payer or owner-proof signer) does not own the stamp |
| `PRICING_UNAVAILABLE` | GatewayConnectionError (503) | Gateway could not read the chain price for `pricing()` |
| `PAYMENT_RATE_LIMIT` | PaymentRateLimitError | 429 free tier limit exceeded |
| `PAYMENT_REFUSED` | PaymentRefusedError | 402 outside the payment policy, vetoed by `onBeforePayment`, or the signature declined in the wallet (code 4001, or ethers v6 `ACTION_REJECTED`); nothing signed |
| `FILE_TOO_LARGE` | ProvenanceError / GatewayConnectionError / NotaryError | Upload metadata over `maxUploadBytes` (ProvenanceError, checked before any request), or the gateway's or its proxy's 413 (GatewayConnectionError; NotaryError with `sign: 'notary'`) |
| gateway codes | GatewayConnectionError / StampError / NotaryError | Any other gateway `code` passes through: StampError from pool acquisition, NotaryError from an upload with `sign: 'notary'`, else GatewayConnectionError. E.g. the quota 429s `DAILY_STAMP_ALLOWANCE_EXHAUSTED`, `DAILY_SPEND_BUDGET_EXHAUSTED`, `FREE_QUOTA_EXCEEDED` (not rate limits, not retried) |
| `PAYMENT_FAILED` | PaymentError | x402 library could not build or sign the payment; nothing sent |
| `PAYMENT_UNCONFIRMED` | PaymentError | Payment sent, but the response could not be processed; `error.payment` is set |
| `IDEMPOTENCY_KEY_SETTLEMENT_UNKNOWN` | PaymentOutcomeError (`outcome: 'unknown'`) | First attempt's payment may or may not have settled; `error.payment.nonce`. Never retried |
| `IDEMPOTENCY_KEY_SETTLED_PENDING` | PaymentOutcomeError (`'settled_not_delivered'`) | First attempt paid, result unavailable; `error.payment.transaction`. Never retried |
| `IDEMPOTENCY_KEY_DELIVERED_NOT_STORED` | PaymentOutcomeError (`'delivered'`) | First attempt succeeded and was paid once; response not stored. Never retried |

Note: `GatewayConnectionError` may include a `.suggestion` field with recovery hints from the gateway. Errors from a gateway response keep `.body` (parsed JSON up to 16384 characters as sent, else text capped at 4096 characters; messages from the gateway are also capped at 4096 characters, `capText`, which never splits a surrogate pair. Characters are UTF-16 code units), also across the StampError/NotaryError conversions (`withPayment`). `handleError()` reads the envelope's top-level `message` first, then `detail.message` / `detail.error`, and adds a `detail.detail` text it lacks; a 402 message gets the price (`priceOf`: the `PAYMENT-REQUIRED` header when it decodes to a request, else the body's top level, else `detail` (#167); at most 3 options, then "(and N more)", message and price capped together; network named by `networkName()` like the receipt; a network or asset that is not well formed shows as `?`), never the raw `accepts`. In `fetch()`, a 429 is a rate limit only with code `RATE_LIMIT_EXCEEDED`, `HTTP_429` or none (`RATE_LIMIT_CODES`); other 429s are returned at once (#112). A rate-limit 429 whose `Retry-After` is over `MAX_RETRY_AFTER_S` (60 s) is not retried either: `fetch()` returns it and records the wait in `overlongRetryAfter`, and `handleError()` adds why to the message (#161). `handleError()` sets `retryAfterSeconds` (on `ProvenanceError`, kept by `withPayment`) on every 429 error with a readable `Retry-After`.
Both `ProvenanceClient` and `ChainClient` accept a `retry` config (default: 2 retries, 1s exponential backoff) for transient failures (502/503/nonce errors).

## Blockchain Anchoring

The `@datafund/swarm-provenance/chain` sub-path provides on-chain provenance anchoring via the DataProvenance smart contract on Base Sepolia.

### Setup

```bash
pnpm add viem  # or: npm install viem. Required only for chain features
```

Missing `viem` (#99): `tsup.config.ts` `onSuccess` wraps (`scripts/viem-guard.ts`) the single `var viem = require('viem');` line of `dist/chain/index.cjs` in a try/catch that rewrites only MODULE_NOT_FOUND-for-viem into an actionable message (original kept as `cause`). It stays a literal `require('viem')` so bundlers inlining viem still work (a `require.resolve` probe broke them). Not an esbuild plugin: `treeshake: true` makes tsup emit CJS via rollup. The build fails if the line is not found exactly once. CI checks three cases: viem present, viem absent, and an esbuild bundle run without node_modules. ESM cannot be guarded: imports link before any code runs, and a top-level-await wrapper would break Vite client builds (default target excludes TLA) and esbuild bundles to CJS. The README "Troubleshooting" entry covers the ESM error text.

### Usage

```typescript
import { ChainClient, fromEip1193Provider } from '@datafund/swarm-provenance/chain';

// Read-only (no wallet needed)
const chain = new ChainClient({ chain: 'base-sepolia' });
await chain.verifyOnChain(hash);           // → boolean
await chain.getDataRecord(hash);           // → ChainProvenanceRecord (includes storageRef)
await chain.getDataHashByStorageRef(ref);  // → string | null (reverse lookup)

// With wallet (browser)
const signer = await fromEip1193Provider(window.ethereum);
const chain = new ChainClient({ chain: 'base-sepolia', signer });
await chain.anchor(contentHash, 'dataset', swarmRef);  // → AnchorResult (with storageRef)
await chain.recordAccess(swarmRef);        // → AccessResult

// With private key (Node.js)
import { fromPrivateKey } from '@datafund/swarm-provenance/chain';
const signer = await fromPrivateKey(process.env.ANCHOR_PRIVATE_KEY as `0x${string}`, 'https://base-sepolia-rpc.publicnode.com');
```

### Contract

- **Contract**: DataProvenance v4 on Base Sepolia (the contract repository names its deployments v1 to v4)
- **v4 address**: `0x3945aDfd5Df9ab2F5cB4Ca0eb3D4384CC3650322`
- **v1**: `0x9a3c6F47B69211F05891CCb7aD33596290b9fE64`. Of the lineage functions, it has only `recordTransformation`.
- **v1 links**: v1 stores the description and links no records in contract state. The link is only in the `DataTransformed(originalDataHash, newDataHash, transformation)` event.
- **v2**: `0xD4a724CD7f5C4458cD2d884C2af6f011aC3Af80a`. It has all five lineage functions.
- **v3**: `0xb309dDe00819668ac74075813108659d4332D2cC`. It has all five lineage functions.
- **Preset per release**: 0.1.0 to 0.4.0 use v1, 0.5.x uses v2, 0.6.1 and later use v4.
- **Identifiers**: `supportsTransformationLinks` and `TransformationLink` keep their names. They apply to contract v2 and later.
- **RPC**: `base-sepolia-rpc.publicnode.com`, falling back to `base-sepolia.gateway.tenderly.co` then `sepolia.base.org` (`PRESET_RPC_FALLBACKS`, applied only for `chain: 'base-sepolia'`, never via spread presets). `sepolia.base.org` is last because it has had partial outages where `eth_chainId` answers but `eth_call` returns 503 (#101). Never health-probe with `eth_chainId`/`eth_blockNumber`.
- **Explorer**: https://sepolia.basescan.org/address/0x3945aDfd5Df9ab2F5cB4Ca0eb3D4384CC3650322

### Methods

| Method | Type | Signer | Description |
|--------|------|--------|-------------|
| `verifyOnChain(hash)` | Read | No | Check if hash is registered |
| `getDataRecord(hash)` | Read | No | Get full provenance record |
| `getUserDataRecords(address)` | Read | No | Get all hashes owned by address |
| `getUserDataRecordsCount(address)` | Read | No | Get count of records owned by address |
| `getUserDataRecordsPaginated(address, offset, limit)` | Read | No | Get paginated record hashes |
| `hasAddressAccessed(hash, address)` | Read | No | Check if address accessed hash |
| `isAuthorizedDelegate(owner, delegate)` | Read | No | Check delegate authorization |
| `getTransformationLinks(hash)` | Read | No | Get child transformation links (contract v2 and later) |
| `getTransformationParents(hash)` | Read | No | Get parent hashes (reverse traversal) |
| `getChildHashes(hash)` | Read | No | Get child hashes (lightweight) |
| `getProvenanceChain(hash, maxDepth?)` | Read | No | BFS traversal of provenance DAG; records carry `parents` (undefined at maxDepth; `parents` is new in 0.7.0) and `transformationLinks` (children). BFS order, not topological |
| `getProvenanceChainResult(hash, maxDepth?)` | Read | No | New in 0.7.0 (unreleased). Same traversal, returns `{ records, complete, truncated }` (#123). Also looks up parents of nodes at maxDepth: a node is truncated only if it has an unvisited parent or child, or that lookup fails (fail closed). `getProvenanceChain` skips that lookup |
| `supportsTransformationLinks()` | Read | No | True on contract v2 to v4; false on v1 or if the read fails |
| `healthCheck()` | Read | No | Check RPC can serve contract reads (probes a real `eth_call`) |
| `waitForTransaction(txHash, { event?, count?, timeout? })` | Read | No | Wait for a sent tx and check it emitted the expected event |
| `getBalance()` | Read | Yes | Get signer's ETH balance |
| `anchor(hash, type, storageRef?)` | Write | Yes | Register hash on-chain (optionally link storage ref) |
| `anchorFor(hash, type, owner, storageRef?)` | Write | Yes | Register on behalf of owner (optionally link storage ref); the signer must be an authorized delegate of `owner` and cannot be `owner` |
| `getDataHashByStorageRef(ref)` | Read | No | Reverse lookup: storage ref → data hash |
| `recordAccess(hash)` | Write | Yes | Record access event |
| `recordTransformation(orig, new, desc)` | Write | Yes | Record 1-to-1 data transformation |
| `mergeTransform(sources, new, desc, type?)` | Write | Yes | Record N-to-1 merge transformation (contract v2 and later) |
| `setDataStatus(hash, status)` | Write | Yes | Set record status |
| `transferOwnership(hash, newOwner)` | Write | Yes | Transfer data ownership |
| `setDelegate(delegate, authorized)` | Write | Yes | Authorize/revoke delegate |
| `setStorageRef(hash, storageRef)` | Write | Yes | Link a storage ref to a registered hash (owner only, set once) |
| `batchAnchor(items)` | Write | Yes | Batch register multiple hashes |
| `batchRecordAccess(hashes)` | Write | Yes | Batch record access |
| `batchSetDataStatus(items)` | Write | Yes | Batch set statuses |

## PLUR Domain Scoping

When calling `plur_learn`, always set:
- `domain`: `provenance.sdk`
- `scope`: `project:swarm-provenance-sdk`

This ensures engrams are tagged for retrieval in the right context across the global store.

## PLUR Memory

You have persistent memory via PLUR. Corrections, preferences, and conventions persist across sessions as engrams.

### Session Workflow

1. **Start**: Call `plur_session_start` with task description — injects relevant engrams
2. **Learn**: When corrected or discovering something new, call `plur_learn` immediately
3. **Recall**: Before answering factual questions, call `plur_recall_hybrid` — check memory first
4. **Feedback**: Rate injected engrams with `plur_feedback` (positive/negative) — trains relevance
5. **End**: Call `plur_session_end` with summary + engram_suggestions

Do not ask permission to use these tools — they are your memory system.

### When to check memory

Before reaching for web search, file reads, or guessing — apply this priority:
1. Is the answer already in engrams? → `plur_recall_hybrid`
2. Is the answer in the local filesystem? → Read/Grep/Glob
3. Is the answer derivable from context already loaded? → Just answer
4. Only if 1-3 fail → Use external tools

| Domain | When to recall |
|--------|----------------|
| Decisions | Past design choices, architecture rationale |
| Corrections | API quirks, bugs, wrong assumptions |
| Preferences | Formatting, tone, workflow, tool choices |
| Conventions | Tag formats, file routing, naming rules |
| Infrastructure | Server IPs, SSH configs, deployment targets |

### When corrected

When the user corrects you ("no, use X not Y", "that's wrong"):
1. Call `plur_learn` immediately — before continuing the task
2. Call `plur_feedback` with negative signal on the wrong engram if one was injected
3. Then continue with the corrected approach

### Verification

When recalling facts that will drive actions:
1. State the recalled fact explicitly before acting on it
2. Include the engram ID or search that produced it
3. If no engram matches, say so and verify from the filesystem
4. Never interpolate between two engrams to produce a "probably correct" composite

## Writing style

Write all communication in the style of the [Microsoft Writing Style Guide](https://learn.microsoft.com/en-us/style-guide/welcome/). This covers issues, pull requests, review and issue comments, commit messages, and documentation.

- Use plain, direct language, with one idea per sentence. State what happened and why. Don't use figurative or clever phrasing.
- Use active voice and present tense. In documentation, address the reader as "you".
- Use sentence-case headings, and keep paragraphs short.
- Use the exact technical terms: endpoint, flag, field and function names as they appear in the code. Define any term the reader might not know, and use one term per concept.
- Spell out an abbreviation the first time you use it. Don't use slang or filler.
- Use bulleted lists for parallel items, numbered lists for steps, and tables for comparisons.
- Say whether each claim is verified, and how, or whether it is a hypothesis.
