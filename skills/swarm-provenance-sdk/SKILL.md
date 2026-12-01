---
name: swarm-provenance-sdk
description: Use the TypeScript SDK @datafund/swarm-provenance to verify a Swarm provenance receipt, upload data on the free tier or with a capped x402 payment, anchor its hash on chain, or record lineage (transformations and merges); use it when a task asks you to store, verify or anchor provenance data from Node.js or a browser.
---

# Swarm provenance SDK

`@datafund/swarm-provenance` stores data on the Swarm network through the provenance
gateway, verifies what it downloads, and anchors data hashes in the DataProvenance contract.
`ProvenanceClient` talks to the gateway. `ChainClient` (from
`@datafund/swarm-provenance/chain`) talks to the contract.

This skill needs version 0.7.0 or later. Version 0.6.1 has no payment cap (`maxAmount`), no
cryptographic check of notary signatures and no `verification` field. Do not pay with 0.6.1.

## Status

- This toolkit is **alpha** software. There are no guarantees, and refunds should not be expected. Spend small amounts, and test on the staging gateway or the free tier first.
- Payments on the production gateway are **real USDC on Base mainnet**.
- On-chain anchoring uses the DataProvenance contract on **Base Sepolia, a testnet**. Testnet gas has no monetary value, and a testnet has no guarantee that it or its records will last. No DataProvenance contract is deployed on Base mainnet yet, so do not present an anchor as a permanent mainnet record.
- Swarm keeps data only while its postage stamp is valid. A new stamp bought with the default settings lasts about 25 hours. The expiry time is an estimate at the current storage price, and a stamp from the gateway's pool has whatever validity it has left. After the stamp expires, the data may no longer be retrievable.

## Regulations

Provenance records are evidence: a content hash, a time, a signer, and links between versions of the data. Such records can help an organization document where data came from and how it was prepared. Some EU rules ask for this kind of documentation. Examples:

- The EU AI Act (Regulation (EU) 2024/1689). Article 10(2) asks for data governance practices for the training data of high-risk AI systems, including the origin of the data and how it was prepared. Article 53(1)(d) asks providers of general-purpose AI models to publish a sufficiently detailed summary of the content used for training.
- The EU Data Act (Regulation (EU) 2023/2854), on fair access to and use of data, including data from connected products and related services. Article 33(1)(a) asks participants in data spaces to describe their datasets, including how the data was collected.

Using this toolkit does not make anyone compliant with these or other laws, and this skill is not legal advice. Do not tell the user that it does.

**Personal data.** Do not upload personal data without the user's explicit decision. Content on Swarm cannot be deleted on request. It stays retrievable until its stamp expires, and copies can remain after that. This makes it hard to meet the right to erasure in the GDPR (Regulation (EU) 2016/679, Article 17). An on-chain anchor stores only a hash, not the data, and the hash cannot be removed from the chain. Under the GDPR, a hash of personal data is generally still personal data, because anyone who holds the original data can link the hash to it (Article 4(5) and Recital 26; EDPB Guidelines 02/2025 on blockchain, paragraph 52).

## Gateways

The production gateway, `https://provenance-gateway.datafund.io`, is the default. To test
without real money, use the free tier (the default) or the staging gateway
`https://provenance-gateway.dev.datafund.io` (Base Sepolia, test USDC).

## Safe defaults

- Start with verification (step 1). It needs no wallet and no payment.
- Then use the free tier (`payment: 'free'`, the default) or the staging gateway.
- Never spend without the user's explicit approval of the amount. This covers an x402
  payment, a stamp purchase and any on-chain transaction.
- Always set `payment.maxAmount` in x402 mode, to the amount the user approved.
- Never ask for, receive or echo a private key. Never put one in a command line, in a file
  in the repository, or in the conversation. The SDK takes a wallet object, not a key. The
  user sets the environment variable (for example `PAYER_PRIVATE_KEY`) outside the
  conversation, or as a secret reference that their shell resolves. Your code only reads
  `process.env`. If the variable is not set, tell the user to set it and stop. In a browser,
  use the user's injected wallet.

## Install

```bash
npm install @datafund/swarm-provenance@^0.7.0
```

If npm has no 0.7.0 yet (`ETARGET`), stop and tell the user. Do not fall back to 0.6.1: it
has no payment cap and no `verification` field.

Node.js 18 or later, and Node.js 20 or later for x402 payments (they need Web Crypto). For
anchoring, also install `viem`. For x402 payments, also install `@x402/fetch`, `@x402/evm` and
`viem` (supported range `>=2.5.0 <2.33.0` for `@x402/*`, a peer dependency):

```bash
npm install viem @x402/fetch@">=2.5.0 <2.33.0" @x402/evm@">=2.5.0 <2.33.0"
```

The examples below are ES modules. Save each one as a `.mjs` file and run it with `node`.

## Step 1: verify a receipt

A receipt is a Swarm reference (64 hex characters) to a signed provenance record.
Verification downloads the record on the free tier and checks it locally.

<!-- TODO(datafund/provenance#33): replace <REFERENCE> with the published demo receipt. -->
```js
// verify.mjs
import { ProvenanceClient } from '@datafund/swarm-provenance';

const client = new ProvenanceClient(); // production gateway, free tier
const result = await client.downloadDocument('<REFERENCE>');
console.log({
  verified: result.verified,
  expectedSigner: result.verification?.expectedSigner,
  expectedSignerSource: result.verification?.expectedSignerSource,
  results: result.verification?.results,
});
```

A verified receipt prints `verified: true`, `expectedSignerSource: 'gateway'`,
`expectedSigner` set to the gateway's notary address, and at least one entry in `results` with
`valid: true` and `dataHashValid: true`. `result.document` holds the record's JSON data.

How to read the result:

- `verified: true`: at least one signature recovers to the expected notary address over the
  SHA-256 of the canonical JSON of `data` and the timestamp. Check `verified === true`, not
  `!== false`.
- `verified: false`: no valid signature by the expected notary. `expectedSignerSource: 'none'`
  means no notary address was available; `verification.error` says why when the lookup
  failed. `results[i].error` has the reason for each signature.
- `verified: undefined`: the record has no signatures, or you passed `verify: false`.
- A record whose `content_hash` does not match its `data` throws `ProvenanceError` with code
  `CONTENT_HASH_MISMATCH`. A reference that is not 64 or 128 hex characters throws
  `INVALID_INPUT` before any request.

The default trusts the gateway that served the record for the notary address. To verify
independently of it, pass the address you trust:
`client.downloadDocument(reference, { notaryAddress })`. `expectedSignerSource` is then
`'option'`.

`downloadDocument()` reads JSON documents (uploaded with `raw: true`). If it throws with the
message "this is a base64 upload: use download() for base64 uploads", call
`client.download(reference)`. It returns the same `verified` and `verification` fields, and the
content as bytes in `file`.

What verification does not prove: the content-hash check is self-consistency only. It does not
bind the data to the reference you asked for. Notary signatures and on-chain anchors give
that binding. See [Security model](../../README.md#security-model).

## Step 2: upload on the free tier

The free tier sends `X-Payment-Mode: free`. It is rate-limited, and the stamp comes from the
gateway's pool, free within a shared daily allowance. No wallet is needed.

```js
// upload-free.mjs
import { ProvenanceClient } from '@datafund/swarm-provenance';

const client = new ProvenanceClient({ payment: 'free' });
const result = await client.upload({ note: 'hello' }, { raw: true, sign: 'notary' });
console.log(result.reference, result.metadata.content_hash, result.expiresAt);
```

- `raw: true` stores a JSON object as is, so step 1's `downloadDocument()` reads it. Without
  `raw`, content (a string, bytes or a `Blob`) is base64-encoded; read it with `download()`.
- `sign: 'notary'` asks the gateway's notary to sign the record.
- `expiresAt` is when the stamp runs out, the gateway's estimate, when it knows one. See
  Status for how long data stays retrievable.
- A free-tier limit throws `PaymentRateLimitError`. Wait `error.retryAfterSeconds` seconds.
  A spent pool allowance throws `StampError` with the gateway's code, for example
  `DAILY_STAMP_ALLOWANCE_EXHAUSTED`. Do not switch to a paid mode without the user's approval.

## Step 3: paid upload with a cap

x402 mode pays for writes in USDC, from a wallet you provide. Reads stay on the free tier.
Every payment the gateway asks for must pass the payment policy before anything is signed;
otherwise the call throws `PaymentRefusedError` and nothing is signed.

1. Get the price, without paying, from the gateway you will pay: use the same `gatewayUrl`
   as the paying client. `uploadBytes` is the size of the request body, which is larger than
   your content: the SDK base64-encodes content unless you use `raw: true`.

```js
// price.mjs
import { ProvenanceClient } from '@datafund/swarm-provenance';

const gatewayUrl = 'https://provenance-gateway.dev.datafund.io'; // the paying client's
const prices = await new ProvenanceClient({ gatewayUrl }).pricing({ uploadBytes: 2048 });
console.log(gatewayUrl, prices.network, prices.currency, prices.quotes.dataUpload?.priceUsd);
```

2. Tell the user the gateway URL, `prices.network`, the currency and the price. Get explicit
   approval of a maximum amount.
3. Test on the staging gateway first (Base Sepolia test USDC, the SDK's default network):

```js
// upload-paid.mjs
import { ProvenanceClient } from '@datafund/swarm-provenance';
import { createWalletClient, http, publicActions } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

// The user sets PAYER_PRIVATE_KEY outside the conversation. Never ask for it or print it.
const key = process.env.PAYER_PRIVATE_KEY;
if (!key?.startsWith('0x')) throw new Error('PAYER_PRIVATE_KEY is not set: ask the user to set it');

const wallet = createWalletClient({
  account: privateKeyToAccount(key),
  chain: baseSepolia,
  transport: http(),
}).extend(publicActions);

const client = new ProvenanceClient({
  gatewayUrl: 'https://provenance-gateway.dev.datafund.io', // staging: test USDC
  payment: { wallet, maxAmount: '0.05' }, // the amount the user approved
});

const result = await client.upload({ note: 'hello' }, { raw: true, sign: 'notary' });
console.log(result.reference, result.payment);
```

4. For the production gateway (real USDC), change three settings: `chain: base` (from
   `viem/chains`) in the wallet, no `gatewayUrl` (or the production URL), and
   `payment: { wallet, network: 'base', maxAmount: '<approved amount>' }`. On Base mainnet
   `maxAmount` is required: without it, `new ProvenanceClient()` throws
   `PaymentConfigurationError`. A config left on the default network fails on the production
   gateway with `PaymentRefusedError` before anything is signed.

Payment settings:

| Option | Default | Use |
|--------|---------|-----|
| `maxAmount` | `'1'` on Base Sepolia test USDC; required elsewhere | Largest single payment, in tokens (`'0.05'` = 5 cents) |
| `network` | `'base-sepolia'` | `'base'` for the production gateway |
| `payTo` | any | Allowed recipients, for example `[prices.payTo]` |
| `onBeforePayment` | none | `(payment) => boolean \| void \| Promise<boolean \| void>`; returning `false`, or throwing, refuses the payment |
| `payForPool` | `false` | Also pay for a pool stamp when the free allowance is spent. That is a second payment: ask first |

After a paid call, report `result.payment` to the user: `transaction`, `network` and
`amountDecimal` (the amount the SDK signed). If `upload()` also paid for its pool stamp, that
receipt is `result.stampPayment`.

When a paid call fails, check these in order:

1. `PaymentOutcomeError`: stop and tell the user. Do not retry and do not pay again. Its
   `outcome` (`'unknown'`, `'settled_not_delivered'` or `'delivered'`) says what happened to
   the payment. This error always has `error.payment` set, so check it first.
2. The message says a retry "does not return a valid answer": stop. Report
   `error.payment.transaction` (or the idempotency key) to the user, for the gateway operator.
3. `error.payment` is set, the error is not a `PaymentOutcomeError`, and `error.code` is
   neither `IDEMPOTENCY_KEY_REUSED` nor `IDEMPOTENCY_KEY_INVALID`: a payment was sent and may
   have settled. Do not retry with a new request. To retry without paying twice, from the
   same wallet and within 24 hours, pass `error.payment.idempotencyKey` as `idempotencyKey`
   and `error.payment.stampId` (when set) as `stampId`. The error message names both.
4. `error.stampPayment` is set and `error.payment` is not: the upload paid nothing, but its
   pool stamp was paid for. Retry with `stampId: error.stampId` only, so you do not pay for
   another stamp. The error message names the stamp.
5. `PaymentRefusedError`: nothing was signed. The message names the check that failed.

To upload to a stamp the wallet owns without paying, use an owner proof:
`client.upload(content, { stampId, ownerSigner: wallet })`. See
[Owner-proof uploads](../../README.md#owner-proof-uploads).

## Step 4: anchor the hash on chain

Use `chain: 'base-sepolia'` (see Status). The SDK's Base mainnet preset has no contract
address. Reads need no wallet. A write sends a transaction
that costs Base Sepolia gas: ask the user before you send one.

First run a read-only check. It sends nothing. Show its output to the user and ask for
approval to send the transaction.

```js
// anchor-check.mjs
import { ChainClient, fromPrivateKey } from '@datafund/swarm-provenance/chain';

// The user sets ANCHOR_PRIVATE_KEY outside the conversation. Never ask for it or print it.
const key = process.env.ANCHOR_PRIVATE_KEY;
if (!key?.startsWith('0x')) throw new Error('ANCHOR_PRIVATE_KEY is not set: ask the user to set it');

const signer = await fromPrivateKey(key, 'https://base-sepolia-rpc.publicnode.com');
const chain = new ChainClient({ chain: 'base-sepolia', signer });

const contentHash = '<CONTENT_HASH>'; // result.metadata.content_hash from the upload
const balance = await chain.getBalance();
console.log(balance.chain, balance.address, balance.balanceEth);
console.log('already registered:', await chain.verifyOnChain(contentHash));
```

Run the send script only after the user approves:

```js
// anchor-send.mjs
import { ChainClient, fromPrivateKey } from '@datafund/swarm-provenance/chain';

// The user sets ANCHOR_PRIVATE_KEY outside the conversation. Never ask for it or print it.
const key = process.env.ANCHOR_PRIVATE_KEY;
if (!key?.startsWith('0x')) throw new Error('ANCHOR_PRIVATE_KEY is not set: ask the user to set it');

const signer = await fromPrivateKey(key, 'https://base-sepolia-rpc.publicnode.com');
const chain = new ChainClient({ chain: 'base-sepolia', signer });

const contentHash = '<CONTENT_HASH>'; // result.metadata.content_hash from the upload
const reference = '<REFERENCE>'; // result.reference from the upload
const anchored = await chain.anchor(contentHash, 'dataset', reference);
console.log(anchored.txHash, anchored.explorerUrl);
console.log(await chain.verifyOnChain(contentHash)); // true once registered
```

- `anchor(dataHash, dataType, storageRef?)` registers the hash and links the Swarm reference.
  `dataType` is 1 to 64 bytes.
- Read-only checks, with `new ChainClient({ chain: 'base-sepolia' })` and no signer:
  `verifyOnChain(hash)` returns a boolean, `getDataRecord(hash)` returns the record, and
  `getDataHashByStorageRef(reference)` returns the hash linked to a reference, or `null`.
- A hash that is already registered throws `DataAlreadyRegisteredError`. Its `ownedBySigner`
  is `true` when the record is yours and `false` when it is someone else's. It is `undefined`
  when the owner could not be read: check again with `getDataRecord(hash)`.
- A sent transaction without a receipt in time throws `ReceiptTimeoutError` with `txHash`.
  Resume with `chain.waitForTransaction(error.txHash, error.expected)`. Do not send again.
- `fromPrivateKey` is for Node.js only. In a browser, use
  `await fromEip1193Provider(window.ethereum)`.

## Lineage

Lineage records link a new data hash to its parents: a transformation (one parent) or a merge
(2 to 50 parents). Each write is a transaction that costs Base Sepolia gas, so ask the user
first, as for anchoring.

- `recordTransformation(originalHash, newHash, description)` and
  `mergeTransform(sourceHashes, newHash, description, newDataType?)` write them.
- Every parent (the original hash, or every merge source) must be owned by the signer's
  address (for example, anchored by it with `anchor()`) and have status `ACTIVE`. The SDK does
  not check ownership or status first. If a parent fails this, a `fromPrivateKey` signer
  fails the write with `ChainTransactionError` naming the contract's reason, because gas is
  estimated first; nothing is sent. With a fixed `gasLimit` on `ChainClient`, or with a
  browser wallet (`fromEip1193Provider`) that lets the user confirm a failing transaction,
  the transaction is sent, reverts and still costs gas.
- A parent (and every merge source) can have at most 100 transformation links. The SDK does
  not check this first. After that, the write fails the same way, with the reason "Max
  transformations reached".
- `newHash` must not be registered: the contract registers it. Do not anchor it first, or the
  SDK refuses the write.
- `description` is 1 to 256 UTF-8 bytes; anything else throws `ChainValidationError`.

First run a read-only check of the parent. Show its output to the user and ask for approval.
For a merge, run the same checks for every source hash before `mergeTransform`. The check
needs no private key: it uses a `ChainClient` without a signer, and reads the signer's
address from `SIGNER_ADDRESS`, which the user sets to their wallet address (not a secret).

```js
// lineage-check.mjs
import { ChainClient, DataStatus } from '@datafund/swarm-provenance/chain';

const me = process.env.SIGNER_ADDRESS?.toLowerCase(); // the wallet that will send the write
if (!me) throw new Error('SIGNER_ADDRESS is not set: ask the user for their wallet address');

const chain = new ChainClient({ chain: 'base-sepolia' }); // read-only, no signer

const originalHash = '<ORIGINAL_HASH>'; // anchored parent
const newHash = '<NEW_HASH>'; // content_hash of the transformed data, not anchored
if (!(await chain.verifyOnChain(originalHash))) throw new Error('Parent not anchored: anchor() it first');
const record = await chain.getDataRecord(originalHash);
console.log('parent owned by signer:', record.owner.toLowerCase() === me);
console.log('parent active:', record.status === DataStatus.ACTIVE);
console.log('parent has room for a link:', record.transformationLinks.length < 100);
console.log('new hash unregistered:', !(await chain.verifyOnChain(newHash)));
```

Run the send script only after the user approves:

```js
// lineage-send.mjs
import { ChainClient, fromPrivateKey } from '@datafund/swarm-provenance/chain';

// The user sets ANCHOR_PRIVATE_KEY outside the conversation. Never ask for it or print it.
const key = process.env.ANCHOR_PRIVATE_KEY;
if (!key?.startsWith('0x')) throw new Error('ANCHOR_PRIVATE_KEY is not set: ask the user to set it');

const signer = await fromPrivateKey(key, 'https://base-sepolia-rpc.publicnode.com');
const chain = new ChainClient({ chain: 'base-sepolia', signer });

const result = await chain.recordTransformation('<ORIGINAL_HASH>', '<NEW_HASH>', 'anonymised copy');
console.log(result.txHash, result.explorerUrl, result.newHash);
```

The result has `txHash`, `blockNumber`, `gasUsed`, `explorerUrl`, `originalHash`, `newHash`
and `description`. To link the new hash to its Swarm reference, send a separate
`setStorageRef(newHash, reference)` transaction (new in 0.7.0): owner only, once per record,
and with the same approval rule.

Reading needs no wallet:

- `getProvenanceChain(hash, maxDepth?)` reads the lineage graph.
  `getTransformationParents(hash)` and `getTransformationLinks(hash)` read one step.
- New in 0.7.0: `setStorageRef()`, `getProvenanceChainResult(hash, maxDepth?)`, which also
  says whether `maxDepth` cut the graph off (`complete`, `truncated`), and the `parents` field
  on the records. The other functions are also in 0.6.1.
- The `base-sepolia` preset supports transformation links and merges. Merges need a contract
  with merge support (v2 or later). For a custom `contractAddress`, check with
  `supportsTransformationLinks()` first.

See [Read operations](../../README.md#read-operations-no-signer-required) and
[Write operations](../../README.md#write-operations-signer-required) in the README.

## More

- [README](../../README.md): full API,
  payment policy, error codes.
- [What `verified` means](../../README.md#what-verified-means)
- [Behavior changes since v0.6.1](../../README.md#behavior-changes-since-v061)
- [CHANGELOG](../../CHANGELOG.md)
