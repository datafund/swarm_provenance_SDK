import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { ProvenanceClient } from '../../src/client.js';
import { ProvenanceError } from '../../src/errors.js';
import { sha256Hex, toBytes } from '../../src/utils.js';

// Gateway-signed documents (tests/fixtures/notary/generate.py), Hardhat #0 as notary
const FIXTURES = new URL('../fixtures/notary/', import.meta.url);
const NOTARY = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OTHER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const REF = 'abcd1234'.repeat(8);

const read = (name: string) => readFileSync(new URL(name, FIXTURES), 'utf8');

type Route = { status: number; body: string };
let routes: Record<string, Route>;
const calls: string[] = [];

function serve(document: string, notary: Record<string, unknown> | 404 = { enabled: true, available: true, address: NOTARY }) {
  routes = {
    [`/api/v1/data/${REF}`]: { status: 200, body: document },
    '/api/v1/notary/info':
      notary === 404 ? { status: 404, body: '{"detail":"Not Found"}' } : { status: 200, body: JSON.stringify(notary) },
  };
}

vi.stubGlobal('fetch', (url: string) => {
  const path = new URL(url).pathname;
  calls.push(path);
  const route = routes[path] ?? { status: 404, body: '{}' };
  return Promise.resolve(new Response(route.body, { status: route.status, headers: { 'content-type': 'application/json' } }));
});

interface FixtureDoc {
  data: string | Record<string, unknown>;
  content_hash: string;
  signatures: Array<Record<string, unknown>>;
}

/** Re-serialise a fixture after editing it (as a malicious uploader would) */
function edit(name: string, change: (doc: FixtureDoc) => void): string {
  const doc = JSON.parse(read(name)) as FixtureDoc;
  change(doc);
  return JSON.stringify(doc);
}

beforeEach(() => {
  calls.length = 0;
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('download() notary verification (#113)', () => {
  it('a genuine notary signature verifies against the gateway-reported address', async () => {
    serve(read('base64-document.json'));
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(true);
    expect(result.verification).toMatchObject({ expectedSigner: NOTARY, expectedSignerSource: 'gateway' });
    expect(result.verification?.results[0]?.recoveredAddress).toBe(NOTARY.toLowerCase());
  });

  it('with notaryAddress pinned, it verifies without asking the gateway', async () => {
    serve(read('base64-document.json'), { enabled: true, available: true, address: OTHER.address });
    const result = await new ProvenanceClient().download(REF, { notaryAddress: NOTARY });

    expect(result.verified).toBe(true);
    expect(result.verification?.expectedSignerSource).toBe('option');
    expect(calls).not.toContain('/api/v1/notary/info');
  });

  it('a pinned notaryAddress that did not sign gives verified: false', async () => {
    serve(read('base64-document.json'));
    const result = await new ProvenanceClient().download(REF, { notaryAddress: OTHER.address });
    expect(result.verified).toBe(false);
  });

  it.each([
    ['address: null', { enabled: false, available: false, address: null }],
    ['no address', { enabled: false, available: false }],
    ['notary endpoint missing (404)', 404 as const],
  ])('with no expected signer (%s), verified is false, not true', async (_label, notary) => {
    serve(read('base64-document.json'), notary);
    const result = await new ProvenanceClient().download(REF);

    expect(result.verified).toBe(false);
    expect(result.verification?.expectedSignerSource).toBe('none');
  });

  it.each([
    ['empty signature', (s: Record<string, unknown>) => (s['signature'] = '')],
    ['missing signature', (s: Record<string, unknown>) => delete s['signature']],
    ['invalid signature bytes', (s: Record<string, unknown>) => (s['signature'] = 'ab'.repeat(64) + '05')],
    ['format string pointing elsewhere', (s: Record<string, unknown>) => (s['signed_message_format'] = 'x')],
  ])('%s gives verified: false', async (_label, mutate) => {
    serve(edit('base64-document.json', (doc) => mutate(doc.signatures[0]!)));
    expect((await new ProvenanceClient().download(REF)).verified).toBe(false);
  });

  it('a well-formed signature by another key, declaring the notary, gives verified: false', async () => {
    serve(
      await (async () => {
        const doc = JSON.parse(read('base64-document.json')) as FixtureDoc;
        const sig = doc.signatures[0]!;
        sig['signature'] = await OTHER.signMessage({ message: `${String(sig['data_hash'])}|${String(sig['timestamp'])}` });
        return JSON.stringify(doc);
      })(),
    );
    expect((await new ProvenanceClient().download(REF)).verified).toBe(false);
  });

  it('a forged document (new data, consistent content_hash, copied signature) gives verified: false', async () => {
    const forgedContent = toBytes('forged');
    serve(
      edit('base64-document.json', (doc) => {
        doc.data = Buffer.from(forgedContent).toString('base64');
        doc.content_hash = sha256Hex(forgedContent);
      }),
    );
    const result = await new ProvenanceClient().download(REF);
    expect(result.verified).toBe(false);
    expect(result.verification?.results[0]?.dataHashValid).toBe(false);
  });

  it('verify: false skips the check and the notary lookup', async () => {
    serve(read('base64-document.json'));
    const result = await new ProvenanceClient().download(REF, { verify: false });
    expect(result.verified).toBeUndefined();
    expect(calls).not.toContain('/api/v1/notary/info');
  });
});

describe('downloadDocument() (#114)', () => {
  it('a genuine notary-signed raw document verifies (floats, big ints, unicode, unsorted keys)', async () => {
    serve(read('raw-document.json'));
    const result = await new ProvenanceClient().downloadDocument(REF);

    expect(result.verified).toBe(true);
    expect(result.verification?.results[0]?.dataHashValid).toBe(true);
  });

  it('a document produced by the Python tools passes the content-hash check', async () => {
    // content_hash in the fixture is sha256(json.dumps(data, sort_keys=True, separators=(',', ':')))
    serve(read('raw-document.json'));
    await expect(new ProvenanceClient().downloadDocument(REF, { verify: false })).resolves.toBeDefined();
  });

  it('a document uploaded by SDK 0.6.x (content_hash over JSON.stringify) still passes', async () => {
    const data = { b: 1, a: 'é' };
    serve(JSON.stringify({ data, content_hash: sha256Hex(JSON.stringify(data)), stamp_id: 'c'.repeat(64) }));
    await expect(new ProvenanceClient().downloadDocument(REF)).resolves.toMatchObject({ document: data });
  });

  it('a wrong content_hash is still rejected', async () => {
    serve(edit('raw-document.json', (doc) => (doc.content_hash = '0'.repeat(64))));
    await expect(new ProvenanceClient().downloadDocument(REF)).rejects.toThrow(ProvenanceError);
  });

  it('tampered data under a genuine signature gives verified: false', async () => {
    // Edit the stored text in place (everything else byte-identical) and fix up
    // content_hash, so only the signature check can catch it
    const original = read('raw-document.json');
    expect(original).toContain('"zeta": 1,');
    let text = original.replace('"zeta": 1,', '"zeta": 2,');
    const { canonicalizeJsonText } = await import('../../src/canonical-json.js');
    const oldHash = (JSON.parse(original) as { content_hash: string }).content_hash;
    // content_hash comes first in the text; data_hash in the signature (same value) stays
    text = text.replace(oldHash, sha256Hex(canonicalizeJsonText(text, ['data'])!));
    serve(text);

    const result = await new ProvenanceClient().downloadDocument(REF);
    expect(result.verified).toBe(false);
    expect(result.verification?.results[0]?.dataHashValid).toBe(false);

    // Control: the untouched original verifies
    serve(original);
    expect((await new ProvenanceClient().downloadDocument(REF)).verified).toBe(true);
  });
});

describe('review round 1 (#135)', () => {
  it('a document with an uploader signature and a genuine notary signature verifies (gateway appends)', async () => {
    serve(
      edit('base64-document.json', (doc) => {
        doc.signatures.unshift({ type: 'author', signer: OTHER.address, signature: '0xabc' });
      }),
    );
    const result = await new ProvenanceClient().download(REF);
    expect(result.verified).toBe(true);
    expect(result.verification?.results.map((r) => r.valid)).toEqual([false, true]);
  });

  it('a signature by an earlier notary key does not stop the current notary signature verifying', async () => {
    const doc = JSON.parse(read('base64-document.json')) as FixtureDoc;
    const genuine = doc.signatures[0]!;
    const earlier = {
      ...genuine,
      signer: OTHER.address,
      signature: await OTHER.signMessage({ message: `${String(genuine['data_hash'])}|${String(genuine['timestamp'])}` }),
    };
    doc.signatures = [earlier, genuine];
    serve(JSON.stringify(doc));
    expect((await new ProvenanceClient().download(REF)).verified).toBe(true);
  });

  it('a document with no data field fails with INVALID_RESPONSE, not a TypeError (#179)', async () => {
    serve(JSON.stringify({ content_hash: '0'.repeat(64), stamp_id: 'c'.repeat(64) }));
    await expect(new ProvenanceClient().downloadDocument(REF)).rejects.toMatchObject({
      name: 'GatewayConnectionError',
      code: 'INVALID_RESPONSE',
    });
  });

  it.each(['f39fd6e51aad88f6f4ce6ab8827279cfffb92266', '', 'notary.eth', '0x1234'])(
    'rejects a malformed notaryAddress (%j) before fetching',
    async (notaryAddress) => {
      serve(read('base64-document.json'));
      await expect(new ProvenanceClient().download(REF, { notaryAddress })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
      expect(calls).toEqual([]);
    },
  );

  it('fetches the gateway notary address once per client', async () => {
    serve(read('base64-document.json'));
    const client = new ProvenanceClient();
    await client.download(REF);
    await client.download(REF);
    expect(calls.filter((p) => p === '/api/v1/notary/info')).toHaveLength(1);
  });

  it('a failed notary lookup fails closed (data still returned) and is not cached', async () => {
    serve(read('base64-document.json'));
    routes['/api/v1/notary/info'] = { status: 500, body: '{"detail":"boom"}' };
    const client = new ProvenanceClient({ retry: { maxRetries: 0 } });

    const first = await client.download(REF);
    expect(first.file.length).toBeGreaterThan(0);
    expect(first.verified).toBe(false);
    expect(first.verification).toMatchObject({ expectedSignerSource: 'none' });
    expect(first.verification?.error).toMatch(/Could not get the gateway notary address/);

    serve(read('base64-document.json'));
    expect((await client.download(REF)).verified).toBe(true);
  });

  it('"no notary address" is not cached: a later download verifies once the gateway reports one', async () => {
    const client = new ProvenanceClient();
    serve(read('base64-document.json'), { enabled: false, available: false, address: null });
    expect((await client.download(REF)).verified).toBe(false);

    serve(read('base64-document.json'));
    expect((await client.download(REF)).verified).toBe(true);
  });

  it('a cached notary address is looked up again when nothing verifies against it (key rotation)', async () => {
    const client = new ProvenanceClient();
    // Before rotation: the gateway's notary is OTHER, and the document is signed by OTHER
    const doc = JSON.parse(read('base64-document.json')) as FixtureDoc;
    const sig = doc.signatures[0]!;
    serve(
      JSON.stringify({
        ...doc,
        signatures: [
          {
            ...sig,
            signer: OTHER.address,
            signature: await OTHER.signMessage({ message: `${String(sig['data_hash'])}|${String(sig['timestamp'])}` }),
          },
        ],
      }),
      { enabled: true, available: true, address: OTHER.address },
    );
    expect((await client.download(REF)).verified).toBe(true);

    // After rotation: the gateway reports NOTARY; the cached OTHER no longer verifies
    serve(read('base64-document.json'));
    const after = await client.download(REF);
    expect(after.verified).toBe(true);
    expect(after.verification?.expectedSigner).toBe(NOTARY);
  });
});

describe('review round 3 (#135)', () => {
  it('a malformed gateway notary address is named in the error and not cached', async () => {
    serve(read('base64-document.json'), { enabled: true, available: true, address: NOTARY.slice(2) });
    const client = new ProvenanceClient();
    const result = await client.download(REF);
    expect(result.verified).toBe(false);
    expect(result.verification?.results[0]?.error).toMatch(/not a valid address/);

    await client.download(REF);
    expect(calls.filter((p) => p === '/api/v1/notary/info')).toHaveLength(2);
  });

  it('concurrent downloads share one notary lookup', async () => {
    serve(read('base64-document.json'));
    const client = new ProvenanceClient();
    const results = await Promise.all([client.download(REF), client.download(REF), client.download(REF)]);
    expect(results.every((r) => r.verified)).toBe(true);
    expect(calls.filter((p) => p === '/api/v1/notary/info')).toHaveLength(1);
  });

  it('re-checks a cached notary address at most once a minute', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const client = new ProvenanceClient();
      serve(read('base64-document.json'));
      await client.download(REF); // caches NOTARY

      // Documents nothing verifies against: the first triggers a re-check, the next ones don't
      serve(edit('base64-document.json', (doc) => (doc.signatures[0]!['signature'] = '')));
      calls.length = 0;
      await client.download(REF);
      await client.download(REF);
      expect(calls.filter((p) => p === '/api/v1/notary/info')).toHaveLength(1);

      now.mockReturnValue(1_000_000 + 61_000);
      await client.download(REF);
      expect(calls.filter((p) => p === '/api/v1/notary/info')).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it('a malformed notaryAddress is ignored with verify: false', async () => {
    serve(read('base64-document.json'));
    const result = await new ProvenanceClient().download(REF, { verify: false, notaryAddress: 'placeholder' });
    expect(result.verified).toBeUndefined();
  });
});

describe('final review (#135)', () => {
  it('a failed re-check keeps the cached notary address', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(5_000_000);
      const client = new ProvenanceClient({ retry: { maxRetries: 0 } });
      serve(read('base64-document.json'));
      await client.download(REF); // caches NOTARY

      // An unverifiable document triggers a re-check while /notary/info is down
      serve(edit('base64-document.json', (doc) => (doc.signatures[0]!['signature'] = '')));
      routes['/api/v1/notary/info'] = { status: 500, body: '{"detail":"down"}' };
      expect((await client.download(REF)).verified).toBe(false);

      // Still down, but a genuine document verifies from the kept address
      serve(read('base64-document.json'));
      routes['/api/v1/notary/info'] = { status: 500, body: '{"detail":"down"}' };
      const result = await client.download(REF);
      expect(result.verified).toBe(true);
      expect(result.verification?.expectedSigner).toBe(NOTARY);
    } finally {
      now.mockRestore();
    }
  });
});

describe('the format each method already read is unchanged (#241)', () => {
  it('download() on a base64 record returns the same file and metadata, with format "base64"', async () => {
    const text = read('base64-document.json');
    const stored = JSON.parse(text) as { data: string; content_hash: string; stamp_id: string };
    serve(text);
    const result = await new ProvenanceClient().download(REF);
    expect(result.format).toBe('base64');
    expect(result.document).toBeUndefined();
    expect(new TextDecoder().decode(result.file)).toBe('hello provenance — ünïcode ✓');
    expect(result.metadata).toEqual({ data: stored.data, content_hash: stored.content_hash, stamp_id: stored.stamp_id });
    expect(result.verified).toBe(true);
  });

  it('downloadDocument() on a raw record returns the same document and metadata, with format "raw" and no file', async () => {
    const text = read('raw-document.json');
    serve(text);
    const result = await new ProvenanceClient().downloadDocument(REF);
    expect(result.format).toBe('raw');
    expect(result.file).toBeUndefined();
    expect(result.document).toBe(result.metadata.data);
    expect(result.metadata.content_hash).toBe((JSON.parse(text) as { content_hash: string }).content_hash);
    expect(result.verified).toBe(true);
  });
});
