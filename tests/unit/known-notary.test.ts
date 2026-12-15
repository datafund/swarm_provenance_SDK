import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ProvenanceClient } from '../../src/client.js';
import { verifyAllSignatures, verifySignature } from '../../src/notary.js';
import type { NotarySignature } from '../../src/types.js';

// A signature by the other Datafund gateway's notary (#269). No test can hold a
// signature by the real production or staging notary key, so this file maps two
// Hardhat test accounts to those names. tests/unit/notaries.test.ts checks the
// real addresses.
const STAGING = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
); // Hardhat #0, the fixture notary
const PRODUCTION = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
); // Hardhat #1
const UNKNOWN = privateKeyToAccount(generatePrivateKey()); // a fresh key, not in the table
const PINNED = '0x1111111111111111111111111111111111111111';

vi.mock('../../src/notaries.js', () => ({
  knownNotary: (address: string) => {
    const lower = address.toLowerCase();
    if (lower === '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266') return 'staging';
    if (lower === '0x70997970c51812dc3a010c7d01b50e0d17dc79c8') return 'production';
    return undefined;
  },
}));

const FIXTURES = new URL('../fixtures/notary/', import.meta.url);
const REF = 'abcd1234'.repeat(8);
const read = (name: string) => readFileSync(new URL(name, FIXTURES), 'utf8');
const lower = (address: string) => address.toLowerCase();

let routes: Record<string, { status: number; body: string }>;

/** Serve a document; the gateway reports `notary` at /notary/info */
function serve(document: string, notary: string) {
  routes = {
    [`/api/v1/data/${REF}`]: { status: 200, body: document },
    '/api/v1/notary/info': {
      status: 200,
      body: JSON.stringify({ enabled: true, available: true, address: notary }),
    },
  };
}

vi.stubGlobal('fetch', (url: string) => {
  const route = routes[new URL(url).pathname] ?? { status: 404, body: '{}' };
  return Promise.resolve(
    new Response(route.body, {
      status: route.status,
      headers: { 'content-type': 'application/json' },
    })
  );
});

interface FixtureDoc {
  data: string;
  signatures: Array<Record<string, unknown>>;
}

/** The base64 fixture, signed by `account` instead (declared signer: `declared`) */
async function signedBy(
  account: typeof STAGING,
  declared: string = account.address
): Promise<string> {
  const doc = JSON.parse(read('base64-document.json')) as FixtureDoc;
  const sig = doc.signatures[0]!;
  sig['signature'] = await account.signMessage({
    message: `${String(sig['data_hash'])}|${String(sig['timestamp'])}`,
  });
  sig['signer'] = declared;
  return JSON.stringify(doc);
}

const stagingSigned = () => read('base64-document.json'); // signed by Hardhat #0 = "staging" here

beforeEach(() => {
  routes = {};
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('a signature by the other known Datafund notary (#269)', () => {
  it('staging-signed record read through production: names the staging notary, verified stays false', async () => {
    serve(stagingSigned(), PRODUCTION.address);
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(false);
    const check = result.verification!.results[0]!;
    expect(check.valid).toBe(false);
    expect(check.signerKnownAs).toBe('staging');
    expect(check.recoveredAddress).toBe(lower(STAGING.address));
    expect(check.error).toBe(
      `Signed by the staging gateway notary (${lower(STAGING.address)}), not by the notary of the gateway you are ` +
        `reading from, the production gateway notary (${lower(PRODUCTION.address)}). The signature is valid for that ` +
        `notary. Set notaryAddress to ${lower(STAGING.address)} to accept it.`
    );
  });

  it('production-signed record read through staging: names the production notary', async () => {
    serve(await signedBy(PRODUCTION), STAGING.address);
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(false);
    const check = result.verification!.results[0]!;
    expect(check.signerKnownAs).toBe('production');
    expect(check.error).toBe(
      `Signed by the production gateway notary (${lower(PRODUCTION.address)}), not by the notary of the gateway you ` +
        `are reading from, the staging gateway notary (${lower(STAGING.address)}). The signature is valid for that ` +
        `notary. Set notaryAddress to ${lower(PRODUCTION.address)} to accept it.`
    );
  });

  it('a gateway notary that is not a known one is described without a name', async () => {
    serve(stagingSigned(), PINNED);
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(false);
    expect(result.verification!.results[0]!.error).toBe(
      `Signed by the staging gateway notary (${lower(STAGING.address)}), not by the notary of the gateway you are ` +
        `reading from (${PINNED}). The signature is valid for that notary. Set notaryAddress to ` +
        `${lower(STAGING.address)} to accept it.`
    );
  });

  it('notaryAddress pinned to the signer: verified true, no signerKnownAs', async () => {
    serve(stagingSigned(), PRODUCTION.address);
    const result = await new ProvenanceClient().download(REF, { notaryAddress: STAGING.address });

    expect(result.verified).toBe(true);
    const check = result.verification!.results[0]!;
    expect(check.valid).toBe(true);
    expect(check.signerKnownAs).toBeUndefined();
    expect(check.error).toBeUndefined();
  });

  it('notaryAddress pinned to another address: says the pinned notary did not sign', async () => {
    serve(stagingSigned(), PRODUCTION.address);
    const result = await new ProvenanceClient().download(REF, { notaryAddress: PINNED });

    expect(result.verified).toBe(false);
    const check = result.verification!.results[0]!;
    expect(check.signerKnownAs).toBe('staging');
    expect(check.error).toBe(
      `Signed by the staging gateway notary (${lower(STAGING.address)}), not by the notary set in notaryAddress ` +
        `(${PINNED}). The signature is valid for that notary. Set notaryAddress to ${lower(STAGING.address)} to accept it.`
    );
  });

  it('notaryAddress pinned to the other known notary names it', async () => {
    serve(stagingSigned(), PRODUCTION.address);
    const result = await new ProvenanceClient().download(REF, {
      notaryAddress: PRODUCTION.address,
    });

    expect(result.verification!.results[0]!.error).toBe(
      `Signed by the staging gateway notary (${lower(STAGING.address)}), not by the notary set in notaryAddress, the ` +
        `production gateway notary (${lower(PRODUCTION.address)}). The signature is valid for that notary. Set ` +
        `notaryAddress to ${lower(STAGING.address)} to accept it.`
    );
  });

  it('an unknown signer keeps the plain mismatch message and has no signerKnownAs', async () => {
    serve(await signedBy(UNKNOWN), PRODUCTION.address);
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(false);
    const check = result.verification!.results[0]!;
    expect(check.signerKnownAs).toBeUndefined();
    expect(check.error).toBe(
      `Signature recovers to ${lower(UNKNOWN.address)}, expected ${lower(PRODUCTION.address)}`
    );
  });

  it('a known signer with a different declared signer keeps the plain mismatch message', async () => {
    serve(await signedBy(STAGING, UNKNOWN.address), PRODUCTION.address);
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(false);
    const check = result.verification!.results[0]!;
    expect(check.signerKnownAs).toBeUndefined();
    expect(check.error).toBe(
      `Signature recovers to ${lower(STAGING.address)}, expected ${lower(PRODUCTION.address)}`
    );
  });

  it('compares addresses case-insensitively and shows them in lowercase', async () => {
    // Checksum-case declared signer, all-lowercase gateway address, checksum-case pin
    serve(await signedBy(STAGING, STAGING.address), lower(PRODUCTION.address));
    const viaGateway = await new ProvenanceClient().download(REF);
    expect(viaGateway.verification!.results[0]!.signerKnownAs).toBe('staging');
    expect(viaGateway.verification!.results[0]!.error).toContain(`(${lower(STAGING.address)})`);
    expect(viaGateway.verification!.results[0]!.error).toContain(`(${lower(PRODUCTION.address)})`);

    serve(await signedBy(STAGING, lower(STAGING.address)), PRODUCTION.address);
    const pinned = await new ProvenanceClient().download(REF, { notaryAddress: STAGING.address });
    expect(pinned.verified).toBe(true);
    expect(pinned.verification!.results[0]!.signerKnownAs).toBeUndefined();

    const pinnedOther = await new ProvenanceClient().download(REF, {
      notaryAddress: PRODUCTION.address.toUpperCase().replace('0X', '0x'),
    });
    expect(pinnedOther.verified).toBe(false);
    expect(pinnedOther.verification!.results[0]!.signerKnownAs).toBe('staging');
    expect(pinnedOther.verification!.results[0]!.error).toContain('the production gateway notary');
  });

  it('downloadDocument() gives the same result as download()', async () => {
    serve(stagingSigned(), PRODUCTION.address);
    const viaDownload = await new ProvenanceClient().download(REF);
    const viaDocument = await new ProvenanceClient().downloadDocument(REF);

    expect(viaDocument.verified).toBe(false);
    expect(viaDocument.verification).toEqual(viaDownload.verification);
    expect(viaDocument.verification!.results[0]!.signerKnownAs).toBe('staging');
  });
});

describe('verifyAllSignatures() and verifySignature() with a known other notary (#269)', () => {
  const doc = JSON.parse(read('base64-document.json')) as {
    data: string;
    signatures: NotarySignature[];
  };
  const sig = doc.signatures[0]!;
  const expectedText = (
    described: string,
    hint = `Set notaryAddress to ${lower(STAGING.address)} to accept it.`
  ) =>
    `Signed by the staging gateway notary (${lower(STAGING.address)}), not by ${described} (${PINNED}). ` +
    `The signature is valid for that notary. ${hint}`;
  const helperHint = `Pass ${lower(STAGING.address)} as the expected signer to accept it.`;

  it('without a source, describe the expected notary as such', () => {
    const all = verifyAllSignatures(doc.signatures, doc, PINNED);
    expect(all.anyValid).toBe(false);
    expect(all.results[0]!.signerKnownAs).toBe('staging');
    expect(all.results[0]!.error).toBe(expectedText('the expected notary', helperHint));

    const one = verifySignature(sig, doc, PINNED);
    expect(one.valid).toBe(false);
    expect(one.signerKnownAs).toBe('staging');
    expect(one.error).toBe(expectedText('the expected notary', helperHint));
  });

  it('with a source, use the same wording as download()', () => {
    expect(
      verifyAllSignatures(doc.signatures, doc, PINNED, undefined, 'gateway').results[0]!.error
    ).toBe(expectedText('the notary of the gateway you are reading from'));
    expect(verifySignature(sig, doc, PINNED, undefined, 'option').error).toBe(
      expectedText('the notary set in notaryAddress')
    );
  });

  it('a valid signature has no signerKnownAs', () => {
    const one = verifySignature(sig, doc, STAGING.address, undefined, 'gateway');
    expect(one.valid).toBe(true);
    expect(one.signerKnownAs).toBeUndefined();
  });
});
