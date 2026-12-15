# Changelog

Release notes for `@datafund/swarm-provenance`. Versions before 0.7.0 have no entries here; see
the git tags (`v0.1.0` to `v0.6.1`).

## 0.8.0

This release changes the text of some error messages and adds a field to the signature
results. Code that matches on these messages should read the entries below on the signature
results (#269), the `PaymentRefusedError` messages (#217) and the messages with payment notes
(#216). `valid` and `verified` are computed as before, and no configuration setting is new or
required.
npm releases are now published from a release tag after approval (see "CI and repository").

- A signature by the notary of the other Datafund gateway no longer reads like tampering. When
  a signature recovers to the notary address that the production or staging gateway publishes,
  not to the expected notary, its declared signer is the same address, and its data hash
  matches, its result in `verification.results` (and the results of `verifyAllSignatures()` and
  `verifySignature()`) has the new field `signerKnownAs` (`'production'` or `'staging'`, the new
  exported type `KnownNotary`), and its error names that notary, says that the signature is
  valid for it, and says to set `notaryAddress` to its address to accept it. Its `valid` stays
  `false`, and it does not make `verified` true. In every other case, including a known signer
  whose declared signer is a different address, the message is the same as before and
  `signerKnownAs` is absent. `download()` and `downloadDocument()` behave the same.
  `verifyAllSignatures()` and `verifySignature()` take a new optional last parameter,
  `expectedSignerSource` (`'option'` or `'gateway'`, the new exported type
  `ExpectedSignerSource`), which only sets the wording of this message. Without it, the message
  says "the expected notary" and ends with "Pass <address> as the expected signer to accept
  it." The three message forms are listed in `docs/api.md`. (#269)
- In x402 mode, a `PaymentRefusedError` message shows a value from the gateway's 402 only when
  it is well formed, as the 402 price in `'none'` mode already does: a network that
  `networkName()` accepts, a `payTo` or asset that is an address, an amount of 1 to 78 decimal
  digits, and a scheme, EIP-712 domain name or version, or transfer method that is a number or
  an ASCII string of at most 64 characters that starts with a letter or digit and contains only
  letters, digits, spaces, `.`, `_`, `-`, `(` and `)`. Any other value shows as `?`. An empty
  asset or recipient shows as `(none)` in a reason; an empty recipient shows as `?` in the
  per-option summary, and an empty asset or recipient as `?` in the wallet-rejection message.
  This covers the policy summary, the reasons, the before-signing re-check and a signature
  rejected in the wallet. The refusal text the SDK builds is capped at
  4096 characters; a policy refusal keeps its `Payment refused before signing: ` prefix and the
  network hint (#226) whole. A 402 with well-formed values gives the same message as before.
  The `request` values in `error.refusals` are unchanged and hold the offered values as
  received; the `reasons` strings use the checked values, as described above. (#217)
- A payment's `transaction` is reported only when the gateway's value is `0x` and 64 hex
  characters, `payer` only when it is an address, and an error's `payment.nonce` only when it
  is `0x` and 64 hex characters, each kept as sent. This applies to `X-Payment-Transaction`,
  the receipt header and the error body, in the same order of precedence as before; a
  malformed value is skipped, so the next source is used. A malformed value is left out of
  `result.payment`, `stampPayment` and `error.payment`, and no error message shows it: a
  message that would name the transaction reads as when none is known. An error message that
  the SDK adds a payment note to (the payment flag, the retry advice, the note about a paid
  pool stamp, including after a policy refusal) is now at most 4096 characters with its
  notes: the notes show whole, as do the network hint of a policy refusal, the `(price: …)` of
  a 402 and the Retry-After note of a 429 before them, and the text before those is cut with
  `…`. A `PaymentOutcomeError` keeps its guidance and the price whole and cuts the gateway's
  message. A `StampError` that has such notes or parts, and whose message would go over the cap
  with the gateway's suggestion or with a note added after it, places the suggestion, cut to
  1024 characters, before those parts and the notes. A `StampError` without them adds the
  suggestion after the message as before, without a cap (#262). Well-formed
  values give the same fields and messages as before. (#216)

### Documentation

- The README no longer marks the 0.7.0 features `parents`, `getProvenanceChainResult()` and the
  0.7.0 input checks as unreleased. The release steps in `RELEASING.md` now include a search of
  the docs for "unreleased" in the pull request that sets the version. (#270)

### CI and repository

- npm publishing starts from a pushed release tag, not from a merge to `main`. A tag `vX.Y.Z`
  on a commit on `main` runs `publish.yml`: the `ci.yml` matrix, the secret scan, and a build
  job that checks that the tagged commit is on `main` and that the tag equals `v` + the
  `package.json` version. The `publish` job then waits for a required reviewer of the GitHub
  environment `npm`, and publishes with trusted publishing (OIDC) and provenance. Only that job
  has `id-token: write`. The workflow no longer creates tags or needs write access, and the
  tip-of-`main` check is removed. A manual run is a dry run that never publishes. For a release
  tag, the secret scan covers the commits since the previous release tag, with the rules of the
  tagged commit, and reports any rule change in that range for the approver. Pushes to `main` now
  run `ci.yml` and the secret scan directly. `RELEASING.md` describes the release steps and the
  required npm trusted-publisher setting. (#250)
- Development dependencies are updated to clear most `pnpm audit` advisories: `vitest` goes from
  `^1.2.0` to `^3.2.7`, and `pnpm.overrides` sets `vite` under vitest to `^6.4.6`, `ws` 8 to
  `^8.23.2`, and `esbuild` and `rollup` under tsup to `0.27.2` and `4.60.3`. `dependencies`,
  `peerDependencies` and the source code are unchanged. Advisories remain in the test and lint
  tools; #251 and #252 track the critical and high ones. (#98)

## 0.7.1

- The npm package now contains `AGENTS.md` and the agent skill
  `skills/swarm-provenance-sdk/SKILL.md`, so coding agents can read them in
  `node_modules/@datafund/swarm-provenance`. The `AGENTS.md` link to `CLAUDE.md`, which is not
  in the package, now points to GitHub. The package description names storing, verifying,
  anchoring and lineage, the keywords add `data-provenance`, `ai-agents`, `audit-trail`,
  `verification` and `mcp`, and the homepage is the toolkit hub,
  `https://github.com/datafund/provenance`. (#246)

## 0.7.0

This release contains the fixes from the 2026-09 audit. Version 0.6.1 was published on
2026-04-08 and has none of them. This file is the complete list of changes. The README section
[Behavior changes since v0.6.1](README.md#behavior-changes-since-v061) summarizes the main ones.

### Breaking changes

- In x402 mode, `payment.maxAmount` is required on any network other than Base Sepolia test
  USDC. On Base Sepolia it defaults to `'1'`. (#106)
- `PaymentWallet` changed from an interface to a type: the wallet methods
  (`PaymentWalletMethods`) combined with either `address` or `account.address`. It still accepts
  a wallet with `address`, and now also one with `account.address`, such as a viem
  `WalletClient`. Code that
  has `interface X extends PaymentWallet` must use an intersection type. (#122, PR #136)
- `download()` and `downloadDocument()` report `verified: false` for documents that 0.6.1
  reported as verified. This covers signature entries whose signature value is empty, missing
  or invalid, signatures by other keys, and every document when no notary address is available.
  A document with no signatures still gets `verified: undefined`, as in 0.6.1. (#113)
- `verified` is now `true` when at least one signature by the expected notary is valid
  (`anyValid`). 0.6.1 required every signature to pass (`allValid`), but it never checked the
  signature bytes, only the data hash and the signer field. So a document with one valid notary
  signature and one with a wrong data hash or a different signer changed from
  `verified: false` to `true`. Check `verification.results` to see each signature.
  (#113, PR #135)
- When the notary address lookup fails, the download returns `verified: false` with
  `verification.error`. In 0.6.1 the download rejected. (#113, PR #135)
- `verifySignature()` and `verifyAllSignatures()` report every signature as invalid without an
  expected signer. `verifyAllSignatures([])` returns `allValid: false` (it returned `true`).
  `verifyDataHash()` and `verifySignature()` accept only the gateway's notary scheme: `type`
  `'notary'`, `hashed_fields: ['data']`, the message format `'{data_hash}|{timestamp}'`, a
  non-empty `timestamp`, and string `signer` and `signature` values. Other signature types are
  invalid. (#113)
- Raw documents (`raw: true`) use SHA-256 of canonical JSON as `content_hash`. This version
  still reads the old form. SDK 0.6.x hashed `JSON.stringify(data)`. The canonical form also
  sorts keys, escapes every non-ASCII character as `\uXXXX`, and prints floats the way Python's
  `repr` does. So SDK 0.6.x rejects a document uploaded with this version unless its keys are
  sorted, its strings are plain ASCII, and its numbers print the same in both forms. (#114)
- `ChainSigner` requires `getChainId()`, and `sendTransaction()` receives an optional
  `chainId`. The parameter type of `fromViemWalletClient()` now requires `getChainId()`, so
  hand-typed mocks without it no longer typecheck. (#115, PR #139)
- A config with only `payment.network: 'eip155:8453'` now pays in mainnet USDC on the
  gateway's x402 v1 path too. Before, it paired with Base Sepolia for v1. (#108)
- A config with only a known `payment.v1Network` now also sets `network`. In 0.6.1, a config with
  only `v1Network: 'base'` paid x402 v2 on Base Sepolia and v1 on mainnet. In 0.7.0 it pays on
  mainnet on both paths, and so requires `maxAmount`. A lone unknown `v1Network` is a
  configuration error. (#108, PR #140)
- An unknown CAIP-2 `payment.network` without `payment.v1Network` is a configuration error.
  0.6.1 used `'base-sepolia'` for v1. (#108, PR #140)
- In x402 mode, `new ProvenanceClient()` throws `PaymentConfigurationError` for an invalid
  payment config, such as a mainnet config without `maxAmount`. In 0.6.1 the constructor threw
  nothing. (#106, PR #138)
- `new ProvenanceClient()` throws `INVALID_INPUT` when `maxUploadBytes` is not a positive
  integer. (#112)
- In x402 mode, `acquireStamp()` and `upload()` without `stampId` no longer pay for pool
  stamps unless `payment.payForPool` is `true`. Without it, a 402 from the pool throws
  `StampError`. (#109)
- In x402 mode, reads use the free tier instead of being paid. Set `payForReads` to pay for
  them. (#106)
- In x402 mode, a rate-limited read now throws `PaymentRateLimitError` with a `payForReads`
  hint. In 0.6.1, x402 mode retried a 429. (#106)
- `download()` and `downloadDocument()` throw `INVALID_INPUT` for a `reference` that is not 64
  or 128 hex characters (with an optional `0x` prefix). (#123)
- `fromPrivateKey` is not in browser builds of `@datafund/swarm-provenance/chain`. Any runtime
  or bundler that resolves the `browser` export condition gets the build without it. (#123)
- The `@x402/fetch` and `@x402/evm` peer range is `>=2.5.0 <2.33.0`. (#106, #110, #208, #214)
- `ChainClient.healthCheck()` makes a real `eth_call` to the contract
  (`getUserDataRecordsCount`) instead of `eth_chainId`. It returns `false` for a wrong contract
  address. (#101, PR #105)
- `BASE_SEPOLIA`, `BASE_MAINNET` and `CHAIN_PRESETS` are frozen and typed `Readonly`. TypeScript
  and strict-mode code reject changes to them. Sloppy-mode CommonJS code ignores the change
  silently. (#101, PR #105)
- For the three idempotency stop codes (`IDEMPOTENCY_KEY_SETTLEMENT_UNKNOWN`,
  `IDEMPOTENCY_KEY_SETTLED_PENDING`, `IDEMPOTENCY_KEY_DELIVERED_NOT_STORED`), `acquireStamp()`
  and notary uploads throw the new `PaymentOutcomeError` instead of `StampError` or
  `NotaryError`. (#102)
- In `'free'` mode, a 429 whose code is not a rate limit no longer throws
  `PaymentRateLimitError`. The call throws an error with the gateway's code instead. Examples
  are `DAILY_STAMP_ALLOWANCE_EXHAUSTED`, `DAILY_SPEND_BUDGET_EXHAUSTED` and
  `FREE_QUOTA_EXCEEDED`. In every mode, such a 429 is not retried. (#112)
- In x402 mode, failures inside the payment library are no longer `GatewayConnectionError`
  (`CONNECTION_FAILED`). A failure before the payment is sent throws `PaymentError` with code
  `PAYMENT_FAILED`. A failure after the payment is sent throws `PaymentError` with code
  `PAYMENT_UNCONFIRMED` and carries `error.payment`. A signature rejected in the wallet throws
  `PaymentRefusedError`. Code that catches `GatewayConnectionError` around x402 calls no longer
  catches these. (#106, #107, PR #138; #112)
- In any mode, a success response whose body is not valid JSON throws `GatewayConnectionError` with
  code `INVALID_RESPONSE` and the HTTP status. This applies to `pricing()`, `acquireStamp()`,
  `upload()`, `download()`, `downloadDocument()`, `notaryInfo()` and `poolStatus()`. Before, a raw
  `SyntaxError` escaped. `download()`, `downloadDocument()`, `notaryInfo()` and `poolStatus()` also
  throw it for a success body that cannot be read, is not a JSON object, or lacks the fields the
  method needs. Before, a raw `TypeError` escaped or `notaryInfo()` returned empty values.
  `download()` and `downloadDocument()` report a record with no `data` field or no string
  `content_hash` as `INVALID_RESPONSE`, not a raw `TypeError` or `CONTENT_HASH_MISMATCH`.
  `pricing()`, `acquireStamp()` and `upload()` now check the fields they read too. `pricing()` needs
  a boolean `x402_enabled`, and optional fields of the right type when present. `acquireStamp()`
  needs a `batch_id` of 64 hex characters, a number `depth` and a string `size_name`. `upload()`
  needs a `reference` of 64 or 128 hex characters, with an optional `0x` prefix. Before, a body of
  `null` threw a raw `TypeError`, `acquireStamp()` could return `batchId: undefined`, and `upload()`
  then sent that as its stamp or returned no `reference`. `upload()` no longer sends the data after
  a malformed pool answer. `PoolStatus.lowReserveWarning` and `AcquiredStamp.fallbackUsed` are
  `false` when the gateway leaves them out, and `INVALID_RESPONSE` when they are not booleans. A
  pool `batch_id` is lowercased, as a caller's `stampId` is (#168). If the request was paid, the
  error carries `error.payment`. After a paid `upload()` or `acquireStamp()`, an `INVALID_RESPONSE`
  for a 200 body that is valid JSON of the wrong shape does not advise a retry with the same
  idempotency key, whether the caller passed the key or the SDK generated it in x402 mode. That body
  is the gateway's own answer, so the retry does not return a valid answer: it gets the same answer
  again, or `IDEMPOTENCY_KEY_DELIVERED_NOT_STORED` when the gateway did not store it. The message
  says to contact the gateway operator with the transaction instead. When `upload()` used a pool
  stamp, it also says to pass `stampId` back with a new idempotency key, so no other stamp is
  needed. A body that could not be read or is not JSON keeps the keyed-retry advice: it is not the
  gateway's answer. (#107, PR #138; #173, #179, #199)
- `fromEip1193Provider` and `fromViemWalletClient` signers implement `switchChain()`. A write
  on the wrong chain now asks the wallet to switch. Wallet users see a new prompt.
  `fromViemWalletClient` does this only when the client has `switchChain`. (#115, PR #139)
- If the wallet does not know the chain, it is asked to add it. This happens only for the
  built-in presets, and with `fromViemWalletClient` only when the client has `addChain`. A
  custom preset's chain must be added to the wallet by hand. (#115, PR #139)
- `parseMetadata()` throws `ProvenanceError` with code `INVALID_INPUT` instead of `SyntaxError`
  or a plain `Error`. See Errors and retries. (#202)
- `DownloadResult.metadata` is typed `ProvenanceMetadata | DocumentMetadata`, because
  `download()` now also returns raw records. TypeScript code that reads `result.metadata.data`
  as a string must first check the new `format` field. `DownloadResult` and
  `DocumentDownloadResult` gain a required `format` field, so hand-built objects of these types
  no longer typecheck without it. See Verification. (#241)
- `download()` reports a record with non-string `data` and a `content_hash` that matches
  neither format as `CONTENT_HASH_MISMATCH`, as `downloadDocument()` does. In 0.6.1 such a
  record usually threw a raw `TypeError` on Node (array `data` gave `CONTENT_HASH_MISMATCH`).
  (#241)
- `fromPrivateKey()` throws `ChainConfigurationError` instead of viem's plain `Error` for an
  invalid private key or an empty `rpcUrl`. See Chain. (#202)

### Payments (x402 mode)

- Upgrade to 0.7.0 before you pay on the production gateway (the default). The production
  gateway has charged real USDC on Base mainnet since 2026-11-06, over x402 v1 and v2. 0.6.1
  has no `maxAmount` or other payment policy: it signs what the gateway's 402 asks for. Only
  `@x402/*` 2.23 or later limits it, with that library's $1 default cap; with older `@x402/*`
  versions there is no limit. (#106, #110)
- The SDK checks every 402 before anything is signed: amount up to `maxAmount`, USDC only
  (or `asset` with `assetDecimals`), scheme `exact` with EIP-3009 only, validity up to
  `payment.maxTimeoutSeconds` (default 600), and optional `payTo` and `onBeforePayment`. A
  refused payment throws `PaymentRefusedError`. (#106)
- The SDK checks the EIP-712 domain the gateway sends (`extra.name` and `extra.version`)
  before signing. It must be `'USD Coin'` / `'2'` for Base mainnet USDC and `'USDC'` / `'2'`
  for Base Sepolia USDC, the values on chain. Another domain, or none, is refused with
  `PaymentRefusedError`. A custom `payment.asset` now also requires
  `payment.assetDomain: { name, version }`. (#143)
- An attempt that sent a payment is not retried. Its error carries `error.payment`. (#107)
  The one exception is a paid write answered `IDEMPOTENCY_KEY_IN_PROGRESS` (409) or
  `IDEMPOTENCY_UNAVAILABLE` (503). It is retried with the same key and a new authorization, at
  most 3 signatures per request. (#102)
- On `@x402/*` 2.23 and later, `maxAmount` replaces the library's $1 default cap. (#110)
- `payment.network: 'base' | 'base-sepolia'` sets both x402 network identifiers. Settings that
  disagree are a configuration error. The default stays Base Sepolia. (#108)
- When a 402 offers no option on the configured network, and the config is plain Base or Base
  Sepolia (`payment.v1Network`, `asset`, `assetDecimals` and `assetDomain` unset), the
  `PaymentRefusedError` message also names the other Base network the gateway asks for and the
  setting to change. For a Base mainnet gateway that is `payment.network: 'base'` and
  `payment.maxAmount`, with a pointer to the staging gateway for test USDC. For a Base Sepolia
  gateway it is `payment.network: 'base-sepolia'`. The hint covers only the network: the
  payment's other checks still apply after the change. This is a message change only: the
  network choice, the defaults (production gateway, Base Sepolia network) and the `refusals`
  array are unchanged. (#226)
- Paid writes send an `Idempotency-Key`, so a retry with the same key does not pay twice.
  `upload()` and `acquireStamp()` take your own key in the `idempotencyKey` option. (#102)
- Errors after a payment carry `payment.idempotencyKey`, and `payment.stampId` for uploads.
  (#102)
- Attempts that may pay, and owner-proof uploads, use the new `paidTimeout` option instead of
  `timeout`. Its default is the larger of `timeout` and 120 seconds. (#102, #124)
- Paid results carry the payment receipt in `payment`, and `stampPayment` when `upload()` paid
  for its pool stamp. (#111)
- Errors from `upload()` after a pool acquisition carry `stampId`, and `stampPayment` when the
  stamp was paid for. (#111)
- `error.payment` gains `network`, `payer`, `amount`, `amountDecimal` and `asset` when the
  gateway sent a receipt header, and `replayed` on an idempotent replay. (#111)
- The policy reads the 402's top-level payment request before the deprecated `detail` copy.
  (#112)
- A paid request that times out says it may have been charged and is not retried. (#119)
- In `'free'` and `'none'` modes, a pool 402 is still a `StampError`. Its code is now the
  gateway's code, or `PAYMENT_REQUIRED`. (#109)
- An unpaid pool acquisition carries no `Idempotency-Key`. The pool's `StampError` message says
  how to continue. (#109)
- The `StampError` for an unpaid pool 402 keeps the 402 response in `error.body`, with its
  price options and code. Before, `error.body` was not set on it. (#163)
- x402 mode on Node 18 without Web Crypto throws `PaymentConfigurationError` that says how to
  fix it. Before, the library failed with an unclear error. (#106, PR #138)
- x402 v2 shapes. A 402 message names the price from the `PAYMENT-REQUIRED` header when that decodes
  to a payment request, else from the body's top level, else its `detail`. So a v2 402 that sends
  the price only in the header now names it, and a 402 with both (the gateway's planned dual mode)
  names the v2 price the library pays. A header that decodes to a JSON object without a readable
  `x402Version` and `accepts` is not a payment request: the message then names the body's price,
  while x402 mode refuses that 402 with `PaymentRefusedError` and pays nothing. (#167, #209)
- `payment.network` and `error.payment.network` have one format: the x402 v1 name
  (`'base-sepolia'`, `'base'`, or `payment.v1Network`), whichever x402 version paid. A v2
  receipt's `'eip155:84532'` is reported as `'base-sepolia'`. 402 price messages name networks
  the same way, except that a CAIP-2 ID with no known v1 name is shown as the 402 sent it. A
  receipt network that has no v1 name, or is malformed, is replaced by the signed network.
  Receipts for well-formed v1 networks are unchanged. The switch to CAIP-2 belongs with the
  removal of x402 v1 in the next major release (#210). (#159, #209)
- `PriceQuote.amount` is new: the gateway's `amount`, else its `max_amount_required`.
  `maxAmountRequired` holds the same value and is deprecated; it is removed with x402 v1 (#210).
  A quote whose amount is not an integer string of 1-78 digits, or whose two amounts differ,
  throws `INVALID_RESPONSE`. (#209)
- The receipt is read from `PAYMENT-RESPONSE`, then `X-PAYMENT-RESPONSE`. x402 headers longer
  than 8192 characters, or that do not decode to a JSON object, are ignored. In x402 mode such
  a `PAYMENT-REQUIRED` header is removed before the library reads it, so the payment is made
  from the v1 body. A network or token in a 402 that is not well formed shows as `?` in the
  message. (#209)

### Verification

- Notary signatures are checked cryptographically. Download results gain `verification`.
  `DownloadOptions` gains `notaryAddress`. (#113)
- A malformed `notaryAddress` throws `INVALID_INPUT`. (#113)
- `verifyAllSignatures()` also returns `anyValid`. (#113)
- `recoverSigner()` works and is exported. In 0.6.1 it threw `NOT_IMPLEMENTED`. (#113, PR #135)
- New runtime dependency: `@noble/curves` `^1.9.1`, used for signature recovery.
  (#113, PR #135)
- `downloadDocument()` accepts genuine notary signatures that 0.6.1 rejected. (#114)
- `download()` and `downloadDocument()` each accept both record formats: base64 (`data` is a
  base64 string, the `upload()` default and the CLI's format) and raw (`data` is a JSON value,
  `upload(content, { raw: true })`). The format is detected from the record and returned in
  `format: 'base64' | 'raw'` (type `RecordFormat`). String `data` is base64 when `content_hash`
  is the hash of its decoded bytes, else raw when it is the hash of the string as a JSON value.
  Both methods check the content hash and the notary signature for both formats.
  - `download()` on a raw record returns `file` as the UTF-8 bytes of the JSON text that
    `content_hash` covers, `document` as the JSON value, and `metadata` as a `DocumentMetadata`.
  - `downloadDocument()` on a base64 record returns `document` as the base64 string as stored,
    and `file` as the decoded bytes.
  - The raw hash is computed from the response text, so floats and large integers keep the form
    the gateway hashed. If the response text cannot be parsed that way, the parsed value is used
    instead. Then a float such as `2.0` or an integer beyond 2^53 can lose its form: the content
    hash check can fail, and signatures are reported as not valid. `downloadDocument()` already
    behaved this way.
  - Raw records written by SDK 0.6.x or earlier (`content_hash` over `JSON.stringify(data)`)
    are still accepted by both methods. The CLI does not accept them.
  - `downloadDocument()` keeps `metadata.encryption`, as `download()` does. 0.6.1 dropped it.

  In 0.6.1, `download()` rejected a raw record and `downloadDocument()` a base64 record. (#241)
- The README and docs state only the guarantees the code gives. The content-hash check is a
  self-consistency check only. (#122, #123)

### Chain

- `fromPrivateKey()` throws `ChainConfigurationError` for an invalid private key or an empty
  `rpcUrl`. Before, viem's plain `Error` escaped. The message does not include the key. (#202)
- `fromEip1193Provider()` throws `ChainConfigurationError` when the wallet refuses account
  access (`eth_requestAccounts`, for example EIP-1193 code 4001), as for a declined chain
  switch. It also throws it for an answer that is not a list starting with an address (`0x`
  and 40 hex characters). Before, the wallet's error escaped as it was, and any string was
  taken as the account. (#202)
- `getBalance()`, `anchor()` and `recordAccess()` throw `ChainConnectionError` when the signer's
  `getAddress()` fails, as writes already did when the signer's `getChainId()` fails. Unlike
  that check, an SDK error from the signer passes through unchanged. Nothing is sent. Before,
  the signer's error escaped as it was. (#202)
- These errors have no `error.cause`: the original error can carry the RPC URL and its key, or
  print the private key, and consoles print a cause even when it is not enumerable. Their
  message is the original message with URLs redacted; for an invalid private key it is the
  SDK's own message. (#202)
- Writes refuse a wrong RPC or signer chain and a contract address without code. (#115)
- `ChainSigner` may implement `switchChain()`. The built-in wallet signers do; see Breaking
  changes. (#115)
- A write succeeds only when the contract's event is in the receipt. Otherwise it throws
  `ChainTransactionError` with `txHash`. (#116)
- A missing receipt throws `ReceiptTimeoutError` with `txHash`. Resume with the new
  `ChainClient.waitForTransaction()` method. (#117)
- Error messages no longer contain RPC URLs or request bodies. (#118)
- `ChainTransactionError.originalError` is not enumerable. (#118)
- RPC read errors in the pre-checks before a write (already registered, duplicate
  transformation) are thrown instead of ignored. (#116, PR #139)
- `ChainClient` fails over between RPC endpoints. The new `ChainClientConfig.rpcFallbacks`
  option sets the fallback list. An explicit `rpcUrl` that is not one of the preset's URLs gets
  no public fallbacks unless you set `rpcFallbacks`. (#101, PR #105)
- `ChainPreset` has a new optional `rpcFallbacks` field for custom presets. (#101, PR #105)
- The `base-sepolia` primary RPC is `base-sepolia-rpc.publicnode.com`. `sepolia.base.org` is no
  longer the primary; it is the last fallback. (#101, #86)
- `getProvenanceChain()` records carry `parents`. (#100)
- `getProvenanceChain()` fails closed. An RPC error in a node's child or parent lookup now
  throws `ChainConnectionError` naming the node. A linked hash that reads as unregistered throws
  `DataNotRegisteredError`. 0.6.1 already threw an RPC error from a node's own record read, but
  it ignored errors from the child and parent lookups and skipped unregistered linked hashes.
  It then returned the partial graph. (#100, PR #132)
- `getProvenanceChain()` throws `ChainValidationError` for a `NaN` `maxDepth`. Before, `NaN`
  turned off the depth limit. (#100, PR #132)
- A fractional `maxDepth` is floored. Before, it was used as given. (#100, PR #132)
- The CommonJS `/chain` entry throws an error that names `viem` when viem is missing. (#99)
- Chain writes no longer retry "replacement underpriced". (#123)
- For every signer, a send that fails with "replacement underpriced" or "already known" throws
  `ChainTransactionError` that says the transaction may still confirm. (#123)
- A `fromPrivateKey` signer handles "already known" itself: it returns the hash of the signed
  transaction, and the write waits for its receipt. Its "replacement underpriced" still throws
  the error above. (#123)
- `fromPrivateKey` signers prepare, sign and send the raw transaction themselves, with the same
  steps as viem's `sendTransaction` for a local account. (#123)
- Writes check their input and throw `ChainValidationError` before any network call. Most of
  these checks are new; before, most of them reached the contract and reverted there. 0.6.1
  already refused some of them, a few only after an on-chain read. The README section
  [Behavior changes since v0.6.1](README.md#behavior-changes-since-v061) lists them.
  `mergeTransform()` checks `newDataType` like the other data types. (#123)
- `getUserDataRecordsPaginated()` throws `ChainValidationError` for a negative or non-integer
  `offset` or `limit`. It threw `ChainConnectionError`. (#123)
- `new ChainClient()` throws `ChainConfigurationError` for a malformed `contractAddress` or a
  `gasLimit` that is not a positive integer. (#123)
- A mixed-case address with a wrong EIP-55 checksum throws `ChainValidationError` before any
  network call. An all-uppercase address is accepted and sent in lowercase. (#123)
- Write results that echo an input address (`anchorFor().owner`,
  `transferOwnership().newOwner`, `setDelegate().delegate`) hold the address that was sent. An
  all-uppercase input comes back in lowercase. (#123)
- `getProvenanceChainResult()` is new. It says whether `maxDepth` cut the lineage off. (#123)
- `DataAlreadyRegisteredError` gains `ownedBySigner`. (#123)
- `ChainClient.setStorageRef()` is new. It links a storage reference to a hash that is already
  registered (the contract's `setStorageRef`: owner only, set once). Like the other writes, it
  checks the chain and the contract first and succeeds only when the contract's
  `StorageRefLinked` event is in the receipt. Its result type `StorageRefResult` is exported
  from `@datafund/swarm-provenance/chain`.
- The embedded contract ABI gains `setStorageRef` and `storageRefToDataHash`. It now has every
  function and event of the contract's published ABI, and a unit test compares the two.

### Errors and retries

- Gateway errors show the gateway's message, keep the response in `error.body`, and a 402
  message names the price. PR #170 merged this and the other #112 changes. (#112)
- Gateway error messages use the envelope's top-level `message`, except for validation errors
  (a `detail` list), which still list the fields. A `detail` text, or `detail.detail`, that the
  message lacks is appended. 0.6.1 never read the top-level `message`: it used the `detail`
  string, the `detail` list or `detail.message`, and otherwise the HTTP status. (#102, #112)
- A non-JSON 413 from the gateway's proxy throws with code `FILE_TOO_LARGE` and the message
  "Upload too large: the gateway's proxy refused the request body". (#112)
- `error.body` holds parsed JSON up to 16384 characters. A larger or non-JSON body is kept as
  text, cut to 4096 characters. Gateway messages are cut to 4096 characters. (#112)
- `health()` returns `false` when the gateway reports `status: 'critical'`. (#112)
- `upload()` refuses metadata over `maxUploadBytes` (default 10485760) with `FILE_TOO_LARGE`
  before it acquires a stamp. It also refuses invalid raw input before that. (#112)
- A signature declined in the wallet throws `PaymentRefusedError`. (#112)
- A raw upload (`raw: true`) whose content JSON cannot represent throws `ProvenanceError` with
  code `INVALID_INPUT` before any request. This covers a circular reference, a `BigInt`, nesting
  deeper than 1000 levels, a `toJSON()` that returns `undefined`, and a `toJSON()` or getter that
  throws. `buildDocumentMetadata()` and `computeNotaryDataHash()` throw the same error. The
  original error is `error.cause`. Before, a raw `TypeError`, `RangeError` or `SyntaxError`, or
  the caller's own error, escaped. (#202)
- `parseMetadata()` throws `ProvenanceError` with code `INVALID_INPUT`. Before, it threw
  `SyntaxError` for text that is not JSON and a plain `Error` for JSON that is not metadata. The
  messages for JSON that is not metadata are unchanged. Text that is not JSON gets a new
  message, "Invalid metadata: not valid JSON", with the `SyntaxError` as `error.cause`. (#202)
- Without `Buffer` (browsers), `base64ToBytes()` and `extractContent()` throw `ProvenanceError`
  with code `INVALID_INPUT` for text that is not valid base64, and `verifyContentHash()` returns
  `false`. Before, a raw `InvalidCharacterError` escaped. (#202)
- The `FILE_TOO_LARGE` message of a base64 upload gives the exact largest content that fits, in
  bytes, with MiB from 1 MiB up, for example "Content up to 7864191 bytes (about 7.5 MiB) fits".
  When only empty content fits, or no content fits, it says so. Before, it estimated the size
  from a fixed 512-byte overhead and showed "about -0.0 MiB" or "about 0.0 MiB" for small
  `maxUploadBytes`. (#202)
- `upload()` of a `Blob` or `File` that cannot be read (for example a `NotReadableError` when
  the file changed after it was picked) throws `ProvenanceError` with code `INVALID_INPUT`
  before any request, with the read error as `error.cause`. Before, the `DOMException` escaped.
  (#202)
- `ProvenanceError` declares `cause`, so `error.cause` can be read with a TypeScript lib older
  than ES2022. The SDK sets it, not enumerable, when it wraps another error. (#202)
- `canonicalizeJsonText()` and `canonicalizeJsonValue()` are the only functions that still throw
  standard errors (`SyntaxError`, `TypeError`, `RangeError`) for arguments of the documented
  types, as documented. (#202)
- Errors from `@datafund/swarm-provenance/chain` and its browser build are `instanceof` the
  `ProvenanceError` from `@datafund/swarm-provenance`, in ESM and CJS. Before, each entry
  bundled its own copy of the class, so `new ChainClient({ chain: 'nope' })` threw an error
  that was not `instanceof ProvenanceError`. `ProvenanceError` now also checks a brand keyed by
  `Symbol.for('@datafund/swarm-provenance/ProvenanceError')`, so it also matches errors from
  another copy of the SDK in the process. Subclasses still match by prototype only. (#205)
- A subclass of an SDK error class keeps its own prototype. Before, the `ProvenanceError`
  constructor set the prototype to `ProvenanceError.prototype`, so for `class MyError extends
  ProvenanceError {}`, `new MyError('x') instanceof MyError` was `false` and the methods of
  `MyError` were missing. The same applied to subclasses of the SDK's other error classes. Error
  names are unchanged. (#205)
- An ethers v6 wallet rejection (code `ACTION_REJECTED`) is also `PaymentRefusedError` with code
  `PAYMENT_REFUSED`. Before, it threw `PaymentError` with code `PAYMENT_FAILED`. (#166)
- A `Retry-After` header given as an HTTP date is honoured. (#123)
- A `Retry-After` value that is neither whole seconds nor a date, such as `"1.5"`, falls back to
  the normal backoff. Before, `"1.5"` was read as 1 second. (#123)
- A `Retry-After` delta-seconds value above `Number.MAX_SAFE_INTEGER` is treated as unreadable:
  `retryAfterSeconds` is undefined, a retry uses the normal backoff, and an
  `IDEMPOTENCY_KEY_IN_PROGRESS` retry waits the 5 s default. Before, such a value was reported
  as, for example, `1e+23`. (#185)
- The 429 retry waits at most 60 seconds for `Retry-After`. When a readable header asks for
  more, the SDK does not wait or retry: it throws the 429 error at once, with the same class
  and code as when the retries run out. Before, it waited as long as a delta-seconds header
  said; a date was read as `NaN`, and the retry did not wait. `health()` returns `false` at once
  for such a 429. Before, it waited and retried, and could return `true`. (#161)
- Errors from a 429 with a readable `Retry-After` have `retryAfterSeconds`, the wait in seconds.
  This includes `GatewayConnectionError` and `StampError`, not only `PaymentRateLimitError`.
  (#161)
- `isValidSwarmReference()` accepts 128-character encrypted references and the `0x` prefix.
  (#123)
- New error codes from the SDK: `PAYMENT_REFUSED` (`PaymentRefusedError`), `PAYMENT_FAILED`,
  `PAYMENT_UNCONFIRMED`, `PAYMENT_REQUIRED` (pool `StampError` without a gateway code),
  `INVALID_RESPONSE`, `FILE_TOO_LARGE` (also before any request), `OWNER_PROOF_FAILED`, and
  `INVALID_SIGNATURE` (`recoverSigner()`). (#102, #106, #107, #109, #112, #113, #124)
- Gateway codes the SDK now handles: `IDEMPOTENCY_KEY_IN_PROGRESS` and
  `IDEMPOTENCY_UNAVAILABLE` (retried), `IDEMPOTENCY_KEY_REUSED` and `IDEMPOTENCY_KEY_INVALID`
  (thrown with the gateway's code), and the three stop codes above. (#102)
- The code `NOT_IMPLEMENTED` is no longer used. (#113)
- `upload()` sends a `stampId` of 64 hex characters in lowercase, as Bee batch ids are. The
  gateway checks stamp ownership against the id without changing its case, so a mixed-case id
  could be refused with 403 `STAMP_OWNERSHIP_DENIED`, on paid and owner-proof uploads alike.
  The lowercase id is also in the stored metadata's `stamp_id`, in `result.metadata.stamp_id`
  and in `error.payment.stampId`. A retry with the same `idempotencyKey` matches with either
  spelling. Verification is not affected: `content_hash` covers `data` only. (#168)
- In browsers, `download()` reports `data` that is not valid base64 as `CONTENT_HASH_MISMATCH`,
  as in Node.js; before, a raw `InvalidCharacterError` escaped. A `CONTENT_HASH_MISMATCH` after
  a paid read now carries `error.payment`, as `INVALID_RESPONSE` does. (#190)

### New

- `pricing()` returns the gateway's price quotes. (#124)
- `UploadOptions.ownerSigner` uploads to a stamp you own with a signed owner proof instead of a
  payment. An owner-proof upload uses the free tier and never pays, in any payment mode. (#124)
- Upload results and `AcquiredStamp` gain `expiresAt`. (#112)
- New client options: `paidTimeout` (#102) and `maxUploadBytes` (#112). New x402 options:
  `maxAmount`, `asset`, `assetDecimals`, `payTo`, `maxTimeoutSeconds`, `onBeforePayment`,
  `payForReads` (#106) and `payForPool` (#109).
- Errors gain `body` (#112), `payment` (#107, #111), and on upload errors `stampId` and
  `stampPayment` (#111). `PaymentRefusedError` has `refusals`, `PaymentOutcomeError` has
  `outcome`, and `ReceiptTimeoutError` has `txHash`, `explorerUrl` and `expected`.
- New exports from `@datafund/swarm-provenance`:
  - Errors: `PaymentOutcomeError` (#102), `PaymentRefusedError` (#106).
  - Payment types: `PaymentReceipt` (#111), `PaymentRequest` (#106), and the type
    `PaymentAttempt` (#107).
  - Notary verification: `recoverSigner`, `computeNotaryDataHash`, `NOTARY_MESSAGE_FORMAT`,
    and the types `SignatureCheck` and `SignatureVerification` (#113).
  - Canonical JSON: `canonicalizeJsonText`, `canonicalizeJsonValue` (#114).
  - Records: the type `RecordFormat` (#241).
  - Pricing and owner proof: `Pricing`, `PricingOptions`, `PriceQuote`, `OwnerSigner`,
    `ownerProofMessage` (#124).
- New exports from `@datafund/swarm-provenance/chain`: `PRESET_RPC_FALLBACKS` (#101),
  `ReceiptTimeoutError` (#117), `rpcErrorMessage` (#118), and the types `ProvenanceChainResult`
  (#123), `ExpectedEvent` (#116) and `StorageRefResult` (#148).
- `verifyDataHash()`, `verifySignature()` and `verifyAllSignatures()` accept a `DocumentMetadata`
  and an optional exact `canonicalData` text. `verifyAllSignatures()` results include
  `dataHashValid` for each signature, and `recoveredAddress` when it was recovered. (#113, #114)

### Documentation

- The README has an alpha notice: no guarantees, refunds should not be expected, and feedback
  goes to info@datafund.io. It states that the production gateway (the default) charges real
  USDC on Base mainnet, and that a config needs `network: 'base'` and a small `maxAmount` to pay
  there. The x402 server and browser examples now use the staging gateway (Base Sepolia, test
  USDC). (#221)
- The `IDEMPOTENCY_KEY_SETTLED_PENDING` error message, the `PaymentOutcomeError` doc comment and
  `docs/api.md` say that refunds should not be expected, as the README does. They no longer
  mention asking for a refund. The error code and type are unchanged, and a unit test keeps the
  wording in step with the README.
- The README and doc comments name the DataProvenance contract versions v1 to v4, as the
  contract repository does, and say which versions support lineage. The default Base Sepolia
  contract is v4. The README feature list links to the lineage reads and writes. (#238)

### CI and repository

- CI fails the build when new commits add a secret. (#121)
- A local editor settings file is removed from the repository and ignored. (#121, PR #103)
- CI runs the payment tests against `@x402/*` 2.23.0, 2.28.0, 2.29.0, 2.30.0, 2.31.0 and 2.32.0.
  (#110, #208, #214)
- The 0.7.0 `@x402/*` peer range is `>=2.5.0 <2.33.0` (0.6.1 had `^2.0.0`). Its upper bound
  is the newest tested minor: the payment tests pass on 2.31.0 and 2.32.0, whose client code
  differs from 2.30.0 only in a check the SDK's payment policy already makes. A unit test
  (`tests/unit/x402-range.test.ts`) fails when the CI test loop, the peer range, the
  lockfile's lower bound, the README, the `publish.yml` comment or `CLAUDE.md` disagree.
  (#214)
- CI checks the built ESM and CJS entries, and an esbuild bundle of them, for `instanceof`
  across the main and chain entries (`scripts/verify-dist-instanceof.mjs`). (#205)
- Integration tests use the dev gateway by default. (#119)
- `publish.yml` publishes to npm only after the `ci.yml` matrix passes for the same commit:
  Node 18 and 20, and the payment tests against `@x402/*` 2.23.0, 2.28.0, 2.29.0, 2.30.0, 2.31.0
  and 2.32.0.
  It installs with `--frozen-lockfile`. `ci.yml` runs with read-only repository access. (#174)
- `publish.yml` publishes to npm only after the secret scan passes for the pushed commits, and
  runs only one publish job at a time. The secret scan runs with read-only repository access.
  (#176)
- `publish.yml` publishes and tags only if the commit is still the tip of `main`, so an older
  push whose checks finish later cannot move npm `latest` back. If a version is on npm but its
  tag is missing on origin, a later run from the tip of `main` pushes the tag without publishing
  again. (#188, #187)
- CI lints the GitHub Actions workflows with actionlint and fails on any finding. (#197)

### Release gate gaps

The release gate in #129 is not fully met. The paid staging test from the #142 comment passed
on 2026-12-02: a paid `upload()` against the staging gateway, retried with the same
`idempotencyKey` and `stampId`, returned the first reference, carried `Idempotent-Replayed:
true` and the first transaction, and the wallet paid once. These items are open:

- #120 is open. These of its items are not done:
  - The `viem` peer range is still `^2.0.0`. The `@x402/*` range is narrowed.
  - `publish.yml` pins its actions by tag, not by SHA.
  - CI checks are not required on `main`. Its protection has no required status checks, so a
    pull request can be merged to `main` before its `ci.yml` checks have passed. `publish.yml`
    still publishes only after the `ci.yml` matrix passes for the merged commit (#174).
  - `development` is not a protected branch.
  - `.mcp.json` and `.claude/settings.json` run `@plur-ai` packages without a pinned version.
- `publish.yml` publishes only from the tip of `main`. A superseded version is not published,
  even when both commits pass, if the newer commit is pushed before the older commit's
  tip-check step runs: if commit A sets 0.7.0 and commit B sets 0.7.1, 0.7.0 then never reaches
  npm. A later commit with the same version publishes that version, from its own code. If the
  newest commit was pushed before the older commit's tip-check step ran, and it fails its
  checks or its push starts no run (a skip marker such as `[skip ci]`, or a push made with
  `GITHUB_TOKEN`), nothing publishes. `publish.yml` has no `workflow_dispatch`, and branch
  protection rejects a direct push to `main`. So the recovery is a new commit that a user merges
  to `main` through a pull request, without a skip marker: for example, an empty commit on a
  branch cut from `main`, merged to `main` by pull request with a merge commit (not squash or
  rebase). A `development` → `main` pull request also works, but it also releases what is on
  `development`. If a failure was flaky, re-run the failed run instead. (#188)
- A publish run from before this change has no tip check. Do not re-run it. (#188)
- If a version is on npm but its tag push failed, a later run tags the tip of `main` only if the
  tip has the same version, so the tag can land on a later commit than the one that published.
  If the tip has a different version, push the tag by hand. (#188)
- `publish.yml` does not compare versions with npm. If the tip of `main` sets an unpublished
  version lower than `latest` (for example a 0.6.2 hotfix after 0.7.0), that version publishes
  and moves `latest` back. The same happens if `main` is force-moved back to an older commit
  with an unpublished version; branch protection disables force pushes to `main` today, so this
  needs a protection change first. The workflow cannot publish such a hotfix under another tag.
  (#188)
- GitHub keeps at most one pending publish job and cancels it by queue order, not by commit. An
  older commit's job can cancel the tip commit's pending job, and then the tip check skips the
  older one, so nothing publishes. If the tip commit's publish run was cancelled, re-run it
  within GitHub's 30-day re-run window; this is safe because of the tip check. After that, merge
  a new commit to `main` through a pull request, without a skip marker. `queue: max` would
  prevent this case. It is not used because GitHub accepting the key is not checked on a real
  run, and an invalid `publish.yml` would stop both publishing and the secret scan of pushes to
  `main`. (#187)
