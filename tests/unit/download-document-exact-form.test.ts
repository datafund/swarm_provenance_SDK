import { describe, it, expect, vi, afterAll } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ProvenanceClient } from '../../src/client.js';
import { MAX_JSON_DEPTH } from '../../src/canonical-json.js';
import { sha256Hex } from '../../src/utils.js';

// downloadDocument() may report verified=true only when the notary signature
// covers the exact canonical text of "data". When that text cannot be read
// (a field elsewhere in the record nests deeper than the lossless parser
// accepts), the signature must not be checked against the parsed value, whose
// numbers may have been rounded or turned into Infinity.

const NOTARY = privateKeyToAccount(generatePrivateKey());
const REF = 'abcd1234'.repeat(8);
const TIMESTAMP = '2026-01-01T00:00:00+00:00';

let body = '';
vi.stubGlobal('fetch', (url: string) => {
  const path = new URL(url).pathname;
  const text = path === `/api/v1/data/${REF}` ? body : '{}';
  return Promise.resolve(new Response(text, { status: 200, headers: { 'content-type': 'application/json' } }));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

/** A notary signature over the given canonical data text */
async function notarise(canonicalData: string): Promise<Record<string, unknown>> {
  const dataHash = sha256Hex(canonicalData);
  return {
    type: 'notary',
    signer: NOTARY.address,
    timestamp: TIMESTAMP,
    data_hash: dataHash,
    signature: await NOTARY.signMessage({ message: `${dataHash}|${TIMESTAMP}` }),
    hashed_fields: ['data'],
    signed_message_format: '{data_hash}|{timestamp}',
  };
}

/** A record whose data text is `dataText`, carrying a signature made for `signedText` */
async function record(dataText: string, signedText: string, deepSibling: boolean): Promise<string> {
  const signature = JSON.stringify(await notarise(signedText));
  const pad = deepSibling ? `,"pad":${'['.repeat(MAX_JSON_DEPTH + 1)}${']'.repeat(MAX_JSON_DEPTH + 1)}` : '';
  return `{"data":${dataText},"content_hash":"${sha256Hex(signedText)}","stamp_id":"${'b'.repeat(64)}","signatures":[${signature}]${pad}}`;
}

describe('downloadDocument(): verified only over the exact text of data', () => {
  it.each([
    ['a large integer rewritten to another that rounds the same', '{"amount":9007199254740993}', '{"amount":9007199254740992}'],
    ['an out-of-range float in place of a signed null', '{"amount":1e400}', '{"amount":null}'],
  ])('%s is not verified when a sibling field nests too deep', async (_label, storedText, signedText) => {
    // Control: without the deep sibling the exact text is read and the copied signature fails
    body = await record(storedText, signedText, false);
    const plain = await new ProvenanceClient().downloadDocument(REF, { notaryAddress: NOTARY.address });
    expect(plain.verified).toBe(false);

    body = await record(storedText, signedText, true);
    const padded = await new ProvenanceClient().downloadDocument(REF, { notaryAddress: NOTARY.address });
    expect(padded.verified).toBe(false);
    expect(padded.verification?.results[0]?.valid).toBe(false);
  });

  it('a genuine signature with the deep sibling still verifies when data is a string', async () => {
    // A JSON string parses exactly, so it needs no lossless text form
    body = await record('"hello"', '"hello"', true);
    const result = await new ProvenanceClient().downloadDocument(REF, { notaryAddress: NOTARY.address });
    expect(result.verified).toBe(true);
  });

  it('control: a genuine signature over object data verifies', async () => {
    body = await record('{"amount":7,"note":null}', '{"amount":7,"note":null}', false);
    const result = await new ProvenanceClient().downloadDocument(REF, { notaryAddress: NOTARY.address });
    expect(result.verified).toBe(true);
  });
});
