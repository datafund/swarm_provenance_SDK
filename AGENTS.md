# AGENTS.md

Instructions for AI agents that use this package or work on this repository.

## Using this package

`@datafund/swarm-provenance` is a TypeScript SDK that stores provenance data on the Swarm
network through the provenance gateway, verifies downloaded records and their notary
signatures, and anchors data hashes in the DataProvenance contract on Base Sepolia. The
skill [`skills/swarm-provenance-sdk/SKILL.md`](skills/swarm-provenance-sdk/SKILL.md) walks
through install, verification, free and paid uploads, anchoring, and how to record lineage
(transformations and merges). It needs version 0.7.0 or later.

The production gateway (the default) charges real USDC on Base mainnet for x402 payments.

Safe defaults:

- Start with verification (`downloadDocument()` or `download()`). It needs no wallet and no
  payment.
- Then use the free tier (`payment: 'free'`, the default, which sends `X-Payment-Mode: free`)
  or the staging gateway `https://provenance-gateway.dev.datafund.io` (Base Sepolia, test
  USDC).
- Never spend without the user's explicit approval of the amount: no x402 payment, stamp
  purchase or on-chain transaction.
- In x402 mode, always set `payment.maxAmount` to the approved amount.
- Never ask for, receive or echo a private key, and never put one in a command line, a file
  in the repository or the conversation. The SDK takes a wallet object. The user sets the
  environment variable outside the conversation (or as a secret reference their shell
  resolves); your code only reads `process.env`. In a browser, use the user's injected wallet.
- Alpha software; anchoring is on Base Sepolia (testnet); see the Status and Regulations
  sections of the skill, including the rule on personal data.

## Working on this repository

Before you propose a change, run these and make sure they pass:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

`pnpm test:integration` needs a running gateway; run it when your change touches gateway
calls and one is available.

Read [`CLAUDE.md`](https://github.com/datafund/swarm_provenance_SDK/blob/main/CLAUDE.md) for the architecture, the data flows, the payment and chain
safety rules, the branching and release workflow, and the writing style. Base feature
branches on `development`.
