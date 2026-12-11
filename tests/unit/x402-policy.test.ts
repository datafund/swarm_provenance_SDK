import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createWalletClient, http, publicActions } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { ProvenanceClient } from '../../src/client.js';
import { UserRejectedRequestError } from 'viem';
import { x402Client } from '@x402/fetch';
import {
  GatewayConnectionError,
  PaymentConfigurationError,
  PaymentRefusedError,
  ProvenanceError,
  StampError,
} from '../../src/errors.js';
import { sha256Hex, toBytes } from '../../src/utils.js';
import type { PaymentRequest, X402PaymentConfig } from '../../src/types.js';

// Drives the REAL @x402/fetch + @x402/evm (whatever version is installed)
// against a stubbed gateway: a 402 first, then the paid retry. Nothing leaves
// the process; payments are signed with Hardhat account #0 (a public test key).

const wallet = createWalletClient({
  account: privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'),
  chain: baseSepolia,
  transport: http('http://127.0.0.1:1'), // never called: signing is local
}).extend(publicActions);

const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const GATEWAY_PAYTO = '0x1111111111111111111111111111111111111111';
const STAMP = 'a'.repeat(64);
/** EIP-712 domain of Base mainnet USDC (name() and version() on chain) */
const USD_COIN = { name: 'USD Coin', version: '2' };
const POOL_STAMP = 'd'.repeat(64);
const POOL_BODY = { batch_id: POOL_STAMP, depth: 17, size_name: 'small', fallback_used: false };
/** Matches the generated Idempotency-Key (#102) */
const ANY_KEY: unknown = expect.any(String);

function requirement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'base-sepolia',
    maxAmountRequired: '10000', // 0.01 USDC
    asset: USDC_SEPOLIA,
    payTo: GATEWAY_PAYTO,
    maxTimeoutSeconds: 60,
    resource: 'http://gateway.test/api/v1/data/',
    description: 'upload',
    mimeType: 'application/json',
    extra: { name: 'USDC', version: '2' },
    ...overrides,
  };
}

interface Seen {
  method: string;
  path: string;
  paid: boolean;
  /** X-Payment-Mode header, if sent */
  mode?: string;
  /** Idempotency-Key header, if sent */
  key?: string;
}

let seen: Seen[];
let accepts: Array<Record<string, unknown>>;
/** x402 protocol of the stub's 402: v1 in the body (the gateway today), v2 in the PAYMENT-REQUIRED header */
let protocol: 1 | 2;
let afterPayment: { status: number; headers?: Record<string, string>; body?: unknown; hang?: boolean };
/** Answers to unpaid requests before the 402 (e.g. a transient 503): a status, or a status and body */
let beforePayment: Array<number | { status: number; body: unknown }>;
/** When set, the v1 402 has the payment request at the top level and this deprecated copy under `detail` */
let detailAccepts: Array<Record<string, unknown>> | undefined;

const gateway = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  // Like real fetch: an already-aborted request is rejected without being sent
  if (request.signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  const paid = request.headers.has('X-PAYMENT') || request.headers.has('PAYMENT-SIGNATURE');
  const path = new URL(request.url).pathname;
  const mode = request.headers.get('X-Payment-Mode') ?? undefined;
  const key = request.headers.get('Idempotency-Key') ?? undefined;
  seen.push({ method: request.method, path, paid, ...(mode ? { mode } : {}), ...(key ? { key } : {}) });
  if (request.headers.has('x-provenance-sdk-attempt')) throw new Error('internal attempt header leaked to the gateway');

  if (!paid && beforePayment.length > 0) {
    const next = beforePayment.shift()!;
    const { status, body } = typeof next === 'number' ? { status: next, body: { detail: 'busy' } } : next;
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  }
  if (!paid && protocol === 2) {
    const header = Buffer.from(JSON.stringify({ x402Version: 2, error: 'Payment required', resource: { url: request.url }, accepts })).toString('base64');
    return Promise.resolve(new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': header } }));
  }
  if (!paid && detailAccepts) {
    // The gateway's current 402: x402 body at the top level, deprecated copy under `detail`
    const error = 'Payment required';
    return Promise.resolve(
      new Response(
        JSON.stringify({ x402Version: 1, error, accepts, code: 'HTTP_402', message: error, detail: { x402Version: 1, error, accepts: detailAccepts } }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      ),
    );
  }
  if (!paid) {
    // The gateway wraps the x402 payload in FastAPI's `detail`. A pool acquisition
    // past the daily allowance also carries the refusal's code and message (#109).
    const refusal =
      path === '/api/v1/pool/acquire'
        ? { code: 'DAILY_STAMP_ALLOWANCE_EXHAUSTED', message: 'Daily stamp allowance used up.' }
        : {};
    return Promise.resolve(
      new Response(JSON.stringify({ detail: { x402Version: 1, error: 'Payment required', accepts, ...refusal } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }
  if (afterPayment.hang) {
    // Never answers: only the client's timeout (AbortSignal) ends the request
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }
  return Promise.resolve(
    new Response(JSON.stringify(afterPayment.body ?? (path === '/api/v1/pool/acquire' ? POOL_BODY : { reference: 'b'.repeat(64) })), {
      status: afterPayment.status,
      headers: { 'content-type': 'application/json', ...afterPayment.headers },
    }),
  );
};
vi.stubGlobal('fetch', gateway);

function client(payment: Partial<X402PaymentConfig> = {}): ProvenanceClient {
  return new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet, ...payment } });
}

const payments = () => seen.filter((s) => s.paid).length;

beforeEach(() => {
  seen = [];
  accepts = [requirement()];
  afterPayment = { status: 200 };
  beforePayment = [];
  detailAccepts = undefined;
  protocol = 1;
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('x402 payment policy with the real x402 library (#106)', () => {
  it('pays an in-policy request once and uploads', async () => {
    const result = await client().upload('hello', { stampId: STAMP });
    expect(result.reference).toBe('b'.repeat(64));
    expect(payments()).toBe(1);
  });

  it.each([
    ['above maxAmount', { maxAmountRequired: '1000001' }, /exceeds maxAmount 1/],
    ['a non-USDC asset', { asset: '0x2222222222222222222222222222222222222222' }, /is not the expected/],
    ['a validity above the bound', { maxTimeoutSeconds: 3600 }, /exceeds maxTimeoutSeconds 600/],
    ['another scheme', { scheme: 'upto' }, /is not 'exact'/],
    ['an unconfigured network', { network: 'base' }, /is not the configured x402 v1 network/],
    ['the other version\'s network name', { network: 'eip155:84532' }, /is not the configured x402 v1 network/],
    ['the permit2 transfer method', { extra: { name: 'USDC', version: '2', assetTransferMethod: 'permit2' } }, /transfer method/],
  ])('refuses a request %s before signing', async (_label, overrides, reason) => {
    accepts = [requirement(overrides)];
    const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect((error as Error).message).toMatch(reason);
    expect(payments()).toBe(0);
  });

  it('refuses a recipient outside payTo', async () => {
    const error = await client({ payTo: ['0x3333333333333333333333333333333333333333'] })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as Error).message).toMatch(/not in payment.payTo/);
    expect(payments()).toBe(0);
  });

  it('refuses a v1 option whose amount and maxAmountRequired disagree (v1 signs maxAmountRequired)', async () => {
    accepts = [requirement({ amount: '1', maxAmountRequired: '500000000' })];
    const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as Error).message).toMatch(/exceeds maxAmount|disagree/);
    expect(payments()).toBe(0);
  });

  it('a non-array payTo is a configuration error', () => {
    expect(() => client({ payTo: GATEWAY_PAYTO as unknown as string[] })).toThrow(PaymentConfigurationError);
  });

  it('pays a recipient inside payTo (case-insensitive)', async () => {
    await client({ payTo: [GATEWAY_PAYTO.toUpperCase().replace('0X', '0x')] }).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it('onBeforePayment sees amount, asset and recipient, and can veto', async () => {
    const asked: PaymentRequest[] = [];
    const error = await client({
      onBeforePayment: (p) => {
        asked.push(p);
        return false;
      },
    })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect(asked).toEqual([
      expect.objectContaining({ amount: '10000', asset: USDC_SEPOLIA, payTo: GATEWAY_PAYTO, network: 'base-sepolia' }),
    ]);
    expect(payments()).toBe(0);
  });

  it('skips a refused option and pays the acceptable one offered after it', async () => {
    accepts = [requirement({ maxAmountRequired: '99000000' }), requirement()];
    const asked: PaymentRequest[] = [];
    await client({ onBeforePayment: (p) => void asked.push(p) }).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
    expect(asked.map((p) => p.amount)).toEqual(['10000']);
  });

  it('GET requests use the free tier, not the paying fetch', async () => {
    const error = await client().download('c'.repeat(64)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect((error as GatewayConnectionError).statusCode).toBe(402);
    expect(seen).toEqual([{ method: 'GET', path: `/api/v1/data/${'c'.repeat(64)}`, paid: false, mode: 'free' }]);
  });

  it('payForReads: true pays for a GET within the policy', async () => {
    afterPayment = { status: 200, body: { data: 'aGk=', content_hash: 'x', stamp_id: STAMP } };
    await client({ payForReads: true }).download('c'.repeat(64)).catch(() => undefined);
    expect(payments()).toBe(1);
    expect(seen[0]?.mode).toBeUndefined();
  });

  it('requires maxAmount everywhere except Base Sepolia test USDC, at construction', () => {
    expect(() => client({ network: 'eip155:8453', v1Network: 'base' })).toThrow(PaymentConfigurationError);
    expect(() => client({ network: 'base' })).toThrow(/maxAmount is required/);
    expect(() => client({ network: 'eip155:137', v1Network: 'polygon' })).toThrow(/maxAmount is required/);
    expect(() => client({ network: 'eip155:8453', v1Network: 'base', maxAmount: '0.25' })).not.toThrow();
  });

  it('a custom asset requires assetDecimals', () => {
    const asset = '0x2222222222222222222222222222222222222222';
    expect(() => client({ asset, maxAmount: '1' })).toThrow(/assetDecimals is required/);
    expect(() => client({ asset, maxAmount: '1', assetDecimals: 18, assetDomain: { name: 'Token', version: '1' } })).not.toThrow();
  });

  it.each([['-1'], ['1e3'], ['0.1234567'], ['abc']])('rejects a malformed maxAmount %j at construction', (maxAmount) => {
    expect(() => client({ maxAmount })).toThrow(PaymentConfigurationError);
  });
});

describe('a paid request is never retried (#107)', () => {
  it('an unpaid write is still retried on a transient 503 (no payment was sent)', async () => {
    beforePayment = [503];
    await new ProvenanceClient({
      gatewayUrl: 'http://gateway.test',
      payment: { wallet },
      retry: { maxRetries: 2, baseDelayMs: 1 },
    }).upload('hello', { stampId: STAMP });
    expect(seen.map((s) => s.paid)).toEqual([false, false, true]);
    expect(payments()).toBe(1);
  });

  it('a timeout while the payment is still being approved is not reported as paid', async () => {
    const error = await new ProvenanceClient({
      gatewayUrl: 'http://gateway.test',
      payment: { wallet, onBeforePayment: () => new Promise((resolve) => setTimeout(() => resolve(true), 100)) },
      paidTimeout: 30,
      retry: { maxRetries: 0 },
    })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);

    expect((error as GatewayConnectionError).code).toBe('TIMEOUT');
    expect((error as GatewayConnectionError).payment).toBeUndefined();
    expect(payments()).toBe(0);
  });

  it('a 502 after payment produces exactly one payment and an error that says so', async () => {
    afterPayment = { status: 502, headers: { 'X-Payment-Transaction': '0xabc1230000000000000000000000000000000000000000000000000000000000' }, body: { detail: 'Bee upload failed' } };
    const error = await new ProvenanceClient({
      gatewayUrl: 'http://gateway.test',
      payment: { wallet },
      retry: { maxRetries: 2, baseDelayMs: 1 },
    })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);

    expect(payments()).toBe(1);
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect((error as GatewayConnectionError).payment).toEqual({
      paymentSent: true,
      transaction: '0xabc1230000000000000000000000000000000000000000000000000000000000',
      idempotencyKey: ANY_KEY,
      stampId: STAMP,
    });
    expect((error as Error).message).toMatch(/may have been charged; transaction 0xabc1230000000000000000000000000000000000000000000000000000000000/);
  });

  it('a timeout after payment produces exactly one payment and an error that says so', async () => {
    afterPayment = { status: 200, hang: true };
    const error = await new ProvenanceClient({
      gatewayUrl: 'http://gateway.test',
      payment: { wallet },
      paidTimeout: 50,
      retry: { maxRetries: 2, baseDelayMs: 1 },
    })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);

    expect(payments()).toBe(1);
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect((error as GatewayConnectionError).code).toBe('TIMEOUT');
    expect((error as GatewayConnectionError).payment).toEqual({
      paymentSent: true,
      idempotencyKey: ANY_KEY,
      stampId: STAMP,
    });
  });

  it('the payment flag survives the NotaryError conversion (sign: notary)', async () => {
    afterPayment = { status: 503, body: { detail: 'notary down' } };
    const error = await client().upload('hello', { stampId: STAMP, sign: 'notary' }).catch((e: unknown) => e);
    expect((error as { payment?: unknown }).payment).toEqual({
      paymentSent: true,
      idempotencyKey: ANY_KEY,
      stampId: STAMP,
    });
    expect(payments()).toBe(1);
  });
});

describe('paid pool acquisition is opt-in (#109)', () => {
  it('without payForPool, upload() does not pay a pool 402 and says how to opt in', async () => {
    const error = await client().upload('hello').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StampError);
    expect((error as StampError).code).toBe('DAILY_STAMP_ALLOWANCE_EXHAUSTED');
    expect((error as Error).message).toMatch(/payForPool/);
    expect((error as StampError).payment).toBeUndefined();
    expect(payments()).toBe(0);
    expect(seen.filter((s) => s.path === '/api/v1/data/')).toHaveLength(0);
    // The unpaid acquisition carries no Idempotency-Key
    const acquisitions = seen.filter((s) => s.path === '/api/v1/pool/acquire');
    expect(acquisitions.length).toBeGreaterThan(0);
    expect(acquisitions.every((s) => s.key === undefined)).toBe(true);
  });

  it('without payForPool, a 429 allowance refusal stays a StampError with the gateway code', async () => {
    // The gateway answers 429 instead of 402 where a payment would not bypass the
    // allowance (testnets by default) or the price cannot be computed
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).pathname === '/api/v1/pool/acquire') {
        seen.push({ method: 'POST', path: '/api/v1/pool/acquire', paid: false });
        const detail = { code: 'DAILY_STAMP_ALLOWANCE_EXHAUSTED', message: 'Daily stamp allowance used up.' };
        return Promise.resolve(
          new Response(JSON.stringify({ detail }), { status: 429, headers: { 'content-type': 'application/json' } })
        );
      }
      return gateway(input, init);
    });
    try {
      const error = await new ProvenanceClient({
        gatewayUrl: 'http://gateway.test',
        payment: { wallet },
        retry: { maxRetries: 0 },
      })
        .acquireStamp()
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StampError);
      expect((error as StampError).code).toBe('DAILY_STAMP_ALLOWANCE_EXHAUSTED');
      expect((error as Error).message).not.toMatch(/payForReads/);
      expect(payments()).toBe(0);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });

  it('without payForPool, acquireStamp() does not pay a pool 402 or ask onBeforePayment', async () => {
    const onBeforePayment = vi.fn(() => true);
    const error = await client({ onBeforePayment }).acquireStamp('medium').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StampError);
    expect((error as Error).message).toMatch(/payForPool/);
    expect(onBeforePayment).not.toHaveBeenCalled();
    expect(payments()).toBe(0);
  });

  it.each([
    ['acquireStamp()', (c: ProvenanceClient) => c.acquireStamp()],
    ['upload()', (c: ProvenanceClient) => c.upload('hello')],
  ])('without payForPool, the StampError from an unpaid pool 402 keeps error.body (%s, #163)', async (_label, call) => {
    const error = await call(client()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StampError);
    expect((error as StampError).payment).toBeUndefined();
    expect((error as StampError).body).toEqual({
      detail: {
        x402Version: 1,
        error: 'Payment required',
        accepts,
        code: 'DAILY_STAMP_ALLOWANCE_EXHAUSTED',
        message: 'Daily stamp allowance used up.',
      },
    });
    expect(payments()).toBe(0);
  });

  it('payForPool: true pays an in-policy pool 402 and the upload', async () => {
    const result = await client({ payForPool: true }).upload('hello');
    expect(result.reference).toBe('b'.repeat(64));
    expect(result.metadata.stamp_id).toBe(POOL_STAMP);
    expect(seen.filter((s) => s.paid).map((s) => s.path)).toEqual(['/api/v1/pool/acquire', '/api/v1/data/']);
  });

  it.each([
    ['above maxAmount', {}, { maxAmountRequired: '1000001' }, /exceeds maxAmount 1/],
    ['with a non-USDC asset', {}, { asset: '0x2222222222222222222222222222222222222222' }, /is not the expected/],
    ['to a recipient outside payTo', { payTo: ['0x3333333333333333333333333333333333333333'] }, {}, /not in payment.payTo/],
  ])('payForPool: true still refuses a pool 402 %s', async (_label, config, overrides, reason) => {
    accepts = [requirement(overrides)];
    const error = await client({ payForPool: true, ...config }).acquireStamp().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as Error).message).toMatch(reason);
    expect(payments()).toBe(0);
  });
});

describe('maxAmount above the library default cap (#110)', () => {
  it('a 2 USDC charge passes with maxAmount "5" on any @x402 version', async () => {
    accepts = [requirement({ maxAmountRequired: '2000000' })];
    await client({ maxAmount: '5' }).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });
});

describe('x402 v2: requirements in the PAYMENT-REQUIRED header', () => {
  const v2 = (overrides: Record<string, unknown> = {}) => ({
    scheme: 'exact',
    network: 'eip155:84532',
    amount: '10000',
    asset: USDC_SEPOLIA,
    payTo: GATEWAY_PAYTO,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
    ...overrides,
  });

  it('pays an in-policy v2 request once', async () => {
    protocol = 2;
    accepts = [v2()];
    await client().upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it('refuses a v2 request above maxAmount, and one using permit2', async () => {
    protocol = 2;
    for (const option of [v2({ amount: '2000000' }), v2({ extra: { name: 'USDC', version: '2', assetTransferMethod: 'permit2' } })]) {
      accepts = [option];
      await expect(client().upload('hello', { stampId: STAMP })).rejects.toThrow(PaymentRefusedError);
    }
    expect(payments()).toBe(0);
  });

  it('narrows the header to the approved option', async () => {
    protocol = 2;
    accepts = [v2({ amount: '99000000' }), v2()];
    await client().upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });
});

describe('free-tier reads in x402 mode', () => {
  it('a read rate limit points to payForReads', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status: 429 })));
    try {
      const error = await client().download('c'.repeat(64)).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/payForReads/);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });
});

describe('review round 3 (#138)', () => {
  it('an option naming the other version\'s network is skipped and the payable one after it is paid', async () => {
    accepts = [requirement({ network: 'eip155:84532' }), requirement()];
    await client().upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it('the timeout bounds an approval that never answers', async () => {
    const started = Date.now();
    const error = await new ProvenanceClient({
      gatewayUrl: 'http://gateway.test',
      payment: { wallet, onBeforePayment: () => new Promise<boolean>(() => undefined) },
      paidTimeout: 50,
      retry: { maxRetries: 0 },
    })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);

    expect((error as GatewayConnectionError).code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(payments()).toBe(0);
  });

  it('a paid 2xx with an unreadable body keeps the payment flag', async () => {
    afterPayment = { status: 200, body: undefined };
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      // Read the headers without consuming the body, which gateway() still needs
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.has('X-PAYMENT')) {
        seen.push({ method: 'POST', path: '/api/v1/data/', paid: true });
        return Promise.resolve(new Response('<html>proxy error</html>', { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
      expect((error as GatewayConnectionError).code).toBe('INVALID_RESPONSE');
      expect((error as GatewayConnectionError).payment).toEqual({
        paymentSent: true,
        idempotencyKey: ANY_KEY,
        stampId: STAMP,
      });
      expect(payments()).toBe(1);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });
});

describe('paid reads with an unreadable body (#173)', () => {
  it.each([['download'], ['downloadDocument']] as const)('a paid 200 to %s() that is not JSON keeps the payment flag', async (method) => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.has('X-PAYMENT')) {
        seen.push({ method: 'GET', path: '/api/v1/data/', paid: true });
        return Promise.resolve(new Response('<html>proxy error</html>', { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const error = await client({ payForReads: true })[method]('c'.repeat(64)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GatewayConnectionError);
      expect((error as GatewayConnectionError).code).toBe('INVALID_RESPONSE');
      expect((error as GatewayConnectionError).statusCode).toBe(200);
      expect((error as GatewayConnectionError).payment).toMatchObject({ paymentSent: true });
      expect((error as Error).message).toMatch(/a payment was sent with this request and may have been charged/);
      expect(payments()).toBe(1);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });
});

describe('paid reads with a body that is not the expected shape (#179)', () => {
  it.each([['download'], ['downloadDocument']] as const)('a paid 200 {} to %s() keeps the payment flag', async (method) => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.has('X-PAYMENT')) {
        seen.push({ method: 'GET', path: '/api/v1/data/', paid: true });
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const error = await client({ payForReads: true })[method]('c'.repeat(64)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GatewayConnectionError);
      expect((error as GatewayConnectionError).code).toBe('INVALID_RESPONSE');
      expect((error as GatewayConnectionError).statusCode).toBe(200);
      expect((error as GatewayConnectionError).payment).toMatchObject({ paymentSent: true });
      expect((error as Error).message).toMatch(/^Invalid response from gateway: expected a JSON object/);
      expect((error as Error).message).toMatch(/a payment was sent with this request and may have been charged/);
      expect(payments()).toBe(1);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });
});

describe('paid requests with a success body that is not the expected shape (#199)', () => {
  const NOTE = /a payment was sent with this request and may have been charged/;
  const SHAPE = /^Invalid response from gateway: expected a JSON object/;
  const OLD_HINT = /To retry without paying twice/;
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  /**
   * The hint for a paid 200 of the wrong shape: the gateway itself sent it, so a
   * keyed retry gets it again or, if it was not stored, IDEMPOTENCY_KEY_DELIVERED_NOT_STORED
   */
  const NO_VALID_ANSWER = /does not return a valid answer/;
  const replayHint = (operation: string, key: string, transaction?: string) =>
    new RegExp(
      escape(
        `The gateway itself sent this answer, so calling ${operation} again with idempotencyKey "${key}" ` +
          'does not return a valid answer. The payment may have been taken: contact the gateway operator with ' +
          (transaction ? `transaction ${transaction}` : 'the idempotency key')
      ) + '$'
    );

  function expectPaidInvalid(error: unknown): GatewayConnectionError {
    expect(error).toBeInstanceOf(GatewayConnectionError);
    const failure = error as GatewayConnectionError;
    expect(failure.code).toBe('INVALID_RESPONSE');
    expect(failure.statusCode).toBe(200);
    expect(failure.payment).toMatchObject({ paymentSent: true });
    expect(failure.message).toMatch(SHAPE);
    expect(failure.message).toMatch(NOTE);
    return failure;
  }

  it.each([
    ['{}', {}],
    ['a body without x402_enabled', { quotes: {} }],
    ['a quote without price_usd', { x402_enabled: true, quotes: { data_upload: { method: 'POST', path: '/api/v1/data/', max_amount_required: '1', description: 'x' } } }],
  ])('a paid 200 to pricing() with %s keeps the payment flag', async (_label, body) => {
    afterPayment = { status: 200, body };
    const error = await client({ payForReads: true }).pricing().catch((e: unknown) => e);
    expectPaidInvalid(error);
    expect(payments()).toBe(1);
  });

  it.each([
    ['{}', {}],
    ['a body without batch_id', { ...POOL_BODY, batch_id: undefined }],
    ['a body whose depth is a string', { ...POOL_BODY, depth: '17' }],
  ])('a paid 200 to acquireStamp() with %s keeps the payment flag and says a keyed retry replays it', async (_label, body) => {
    afterPayment = { status: 200, body };
    const error = await client({ payForPool: true }).acquireStamp('small', { idempotencyKey: 'pool-1' }).catch((e: unknown) => e);
    const failure = expectPaidInvalid(error);
    expect(failure).not.toBeInstanceOf(StampError);
    expect(failure.payment).toMatchObject({ idempotencyKey: 'pool-1' });
    expect(failure.message).toMatch(replayHint('acquireStamp()', 'pool-1'));
    expect(failure.message).not.toMatch(OLD_HINT);
    expect(payments()).toBe(1);
  });

  it.each([
    ['{}', {}],
    ['a reference that is not hex', { reference: 'not-a-reference' }],
  ])('a paid 200 to upload() with %s keeps the payment flag and the stamp, and says a keyed retry replays it', async (_label, body) => {
    afterPayment = { status: 200, body };
    const error = await client().upload('hello', { stampId: STAMP, idempotencyKey: 'up-1' }).catch((e: unknown) => e);
    const failure = expectPaidInvalid(error);
    expect(failure.payment).toEqual({ paymentSent: true, idempotencyKey: 'up-1', stampId: STAMP });
    expect(failure.message).toMatch(replayHint('upload()', 'up-1'));
    expect(failure.message).not.toMatch(OLD_HINT);
    expect(payments()).toBe(1);
  });

  it.each([
    ['upload()', (c: ProvenanceClient) => c.upload('hello', { stampId: STAMP, idempotencyKey: 'k-tx' })],
    ['acquireStamp()', (c: ProvenanceClient) => c.acquireStamp('small', { idempotencyKey: 'k-tx' })],
  ] as const)('a malformed paid 200 to %s names the transaction to give the operator', async (operation, call) => {
    const tx = '0x' + '7'.repeat(64);
    afterPayment = { status: 200, body: {}, headers: { 'X-Payment-Transaction': tx } };
    const failure = expectPaidInvalid(await call(client({ payForPool: true })).catch((e: unknown) => e));
    expect(failure.payment).toMatchObject({ transaction: tx });
    expect(failure.message).toMatch(replayHint(operation, 'k-tx', tx));
  });

  it.each([
    ['upload()', (c: ProvenanceClient) => c.upload('hello', { stampId: STAMP, idempotencyKey: 'k-err' }), ` and stampId "${STAMP}"`],
    ['acquireStamp()', (c: ProvenanceClient) => c.acquireStamp('small', { idempotencyKey: 'k-err' }), ''],
  ] as const)('a paid request to %s answered with an error status keeps the retry advice', async (operation, call, stamp) => {
    afterPayment = { status: 500, body: { detail: 'Internal server error during upload' } };
    const error = (await call(client({ payForPool: true })).catch((e: unknown) => e)) as ProvenanceError;
    expect(error.payment).toMatchObject({ paymentSent: true, idempotencyKey: 'k-err' });
    expect(error.message).toMatch(new RegExp(escape(`To retry without paying twice, call ${operation} again with idempotencyKey "k-err"${stamp}`) + '$'));
    expect(error.message).not.toMatch(NO_VALID_ANSWER);
  });

  /** A body that fails while it is read, as a connection reset mid-body does */
  const resetBody = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    });

  // The gateway stores the answer its own app produced. A body lost in transit or
  // replaced by a proxy is not that answer, so a keyed retry can recover the stored one
  it.each([
    ['upload()', 'a 200 that is not JSON', (): string => '<html>proxy error</html>', ` and stampId "${STAMP}"`],
    ['upload()', 'a 200 whose body cannot be read', resetBody, ` and stampId "${STAMP}"`],
    ['acquireStamp()', 'a 200 that is not JSON', (): string => '<html>proxy error</html>', ''],
    ['acquireStamp()', 'a 200 whose body cannot be read', resetBody, ''],
  ] as const)('a paid %s with %s keeps the advice to retry with the same key', async (operation, _label, body, stamp) => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.has('X-PAYMENT')) {
        seen.push({ method: 'POST', path: operation === 'upload()' ? '/api/v1/data/' : '/api/v1/pool/acquire', paid: true });
        return Promise.resolve(new Response(body(), { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const c = client({ payForPool: true });
      const error = (await (operation === 'upload()'
        ? c.upload('hello', { stampId: STAMP, idempotencyKey: 'k-lost' })
        : c.acquireStamp('small', { idempotencyKey: 'k-lost' })
      ).catch((e: unknown) => e)) as GatewayConnectionError;
      expect(error).toBeInstanceOf(GatewayConnectionError);
      expect(error.code).toBe('INVALID_RESPONSE');
      expect(error.payment).toMatchObject({ paymentSent: true, idempotencyKey: 'k-lost' });
      expect(error.message).toMatch(new RegExp(escape(`To retry without paying twice, call ${operation} again with idempotencyKey "k-lost"${stamp}`) + '$'));
      expect(error.message).not.toMatch(NO_VALID_ANSWER);
      expect(payments()).toBe(1);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });

  it('a paid upload with a paid pool stamp and a malformed 200 keeps both payments', async () => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      // Read the headers and URL without consuming the body, which gateway() still needs
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      const url = input instanceof Request ? input.url : String(input);
      if (headers.has('X-PAYMENT') && new URL(url).pathname === '/api/v1/data/') {
        seen.push({ method: 'POST', path: '/api/v1/data/', paid: true });
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const error = await client({ payForPool: true }).upload('hello').catch((e: unknown) => e);
      const failure = expectPaidInvalid(error);
      expect(failure.payment).toMatchObject({ stampId: POOL_STAMP, idempotencyKey: ANY_KEY });
      expect(failure.stampId).toBe(POOL_STAMP);
      expect(failure.stampPayment).toBeDefined();
      expect(failure.message).toMatch(/does not return a valid answer\. The payment may have been taken: contact the gateway operator with /);
      expect(failure.message).toMatch(new RegExp(escape(`. The pool stamp can still be used: to upload without buying another, call upload() again with stampId "${POOL_STAMP}" and a new idempotencyKey`) + '$'));
      expect(failure.message).not.toMatch(OLD_HINT);
      expect(seen.filter((s) => s.paid).map((s) => s.path)).toEqual(['/api/v1/pool/acquire', '/api/v1/data/']);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });

  it('a paid upload with a free pool stamp and a malformed 200 says the stamp can be reused, not bought', async () => {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      const url = input instanceof Request ? input.url : String(input);
      const path = new URL(url).pathname;
      if (path === '/api/v1/pool/acquire') {
        seen.push({ method: 'POST', path, paid: false });
        return Promise.resolve(
          new Response(JSON.stringify(POOL_BODY), { status: 200, headers: { 'content-type': 'application/json' } })
        );
      }
      if (headers.has('X-PAYMENT') && path === '/api/v1/data/') {
        seen.push({ method: 'POST', path, paid: true });
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const error = await client().upload('hello').catch((e: unknown) => e);
      const failure = expectPaidInvalid(error);
      expect(failure.stampId).toBe(POOL_STAMP);
      expect(failure.stampPayment).toBeUndefined();
      expect(failure.message).toMatch(new RegExp(escape(`. The pool stamp can still be used: to upload without taking another, call upload() again with stampId "${POOL_STAMP}" and a new idempotencyKey`) + '$'));
      expect(seen.filter((s) => s.paid).map((s) => s.path)).toEqual(['/api/v1/data/']);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });

  it('a payForPool upload whose paid acquisition answers {} keeps the payment flag and sends no data', async () => {
    afterPayment = { status: 200, body: {} };
    const error = await client({ payForPool: true }).upload('hello', { idempotencyKey: 'up-2' }).catch((e: unknown) => e);
    const failure = expectPaidInvalid(error);
    expect(failure.stampId).toBeUndefined();
    expect(failure.message).toMatch(replayHint('upload()', 'up-2'));
    expect(failure.message).not.toMatch(OLD_HINT);
    expect(seen.some((s) => s.path === '/api/v1/data/')).toBe(false);
    expect(payments()).toBe(1);
  });
});

describe('paid reads of a record that fails verification (#190)', () => {
  const HELLO = { data: 'aGVsbG8=', content_hash: sha256Hex(toBytes('hello')), stamp_id: STAMP };
  const RAW = { data: { a: 1 }, content_hash: sha256Hex(toBytes('{"a":1}')), stamp_id: STAMP };

  /**
   * Answer the paid retry of the download with `body`; return the error.
   * `browser`: Buffer is removed from when the paid response is made until
   * the call returns, so the SDK decodes base64 with atob.
   */
  async function paidFailure(
    method: 'download' | 'downloadDocument',
    body: unknown,
    browser = false
  ): Promise<GatewayConnectionError> {
    const saved = globalThis.Buffer;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.has('X-PAYMENT')) {
        seen.push({ method: 'GET', path: '/api/v1/data/', paid: true });
        const text = JSON.stringify(body);
        const response = new Response(text, { status: 200 });
        if (browser) {
          // Response.text() itself needs Buffer: answer it from the string
          response.text = () => Promise.resolve(text);
          (globalThis as { Buffer?: unknown }).Buffer = undefined;
        }
        return Promise.resolve(response);
      }
      return gateway(input, init);
    });
    try {
      const paying = client({ payForReads: true });
      const error = await paying[method]('c'.repeat(64))
        .catch((e: unknown) => e)
        .finally(() => {
          globalThis.Buffer = saved;
        });
      expect(error).toBeInstanceOf(ProvenanceError);
      expect((error as ProvenanceError).payment).toMatchObject({ paymentSent: true });
      expect((error as Error).message).toMatch(/ \(a payment was sent with this request and may have been charged\)$/);
      expect(payments()).toBe(1);
      return error as GatewayConnectionError;
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  }

  it.each([
    ['download', { ...HELLO, content_hash: '0'.repeat(64) }],
    ['downloadDocument', { ...RAW, content_hash: '0'.repeat(64) }],
  ] as const)('a paid 200 with a wrong hash to %s() keeps the payment flag', async (method, body) => {
    const error = await paidFailure(method, body);
    expect(error.code).toBe('CONTENT_HASH_MISMATCH');
    expect(error.message).toMatch(/^Content hash verification failed \(a payment/);
  });

  it('a paid 200 string record that atob cannot decode to download() is CONTENT_HASH_MISMATCH with the payment flag', async () => {
    const error = await paidFailure('download', { data: 'x', content_hash: '0'.repeat(64), stamp_id: STAMP }, true);
    expect(error.code).toBe('CONTENT_HASH_MISMATCH');
    expect(error.message).toMatch(/^Content hash verification failed \(a payment/);
  });

  it('a paid 200 raw record with a wrong hash to download() is CONTENT_HASH_MISMATCH with the payment flag', async () => {
    const error = await paidFailure('download', { ...RAW, content_hash: '0'.repeat(64) });
    expect(error.code).toBe('CONTENT_HASH_MISMATCH');
    expect(error.message).toMatch(/^Content hash verification failed \(a payment/);
  });
});

describe('paid reads of the other record format (#241)', () => {
  const HELLO = { data: 'aGVsbG8=', content_hash: sha256Hex(toBytes('hello')), stamp_id: STAMP };
  const RAW = { data: { a: 1 }, content_hash: sha256Hex(toBytes('{"a":1}')), stamp_id: STAMP };
  const RAW_STRING = { data: 'x', content_hash: sha256Hex(toBytes('"x"')), stamp_id: STAMP };

  /** Answer the paid retry of the download with `body`; return the result */
  async function paidRead(method: 'download' | 'downloadDocument', body: unknown) {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.has('X-PAYMENT')) {
        seen.push({ method: 'GET', path: '/api/v1/data/', paid: true });
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      }
      return gateway(input, init);
    });
    try {
      const result = await client({ payForReads: true })[method]('c'.repeat(64));
      expect(payments()).toBe(1);
      return result;
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  }

  it('a paid 200 base64 record to downloadDocument() returns it with its decoded bytes', async () => {
    const result = await paidRead('downloadDocument', HELLO);
    expect(result.format).toBe('base64');
    expect(new TextDecoder().decode((result as { file: Uint8Array }).file)).toBe('hello');
  });

  it('a paid 200 raw record to download() returns it', async () => {
    const result = await paidRead('download', RAW);
    expect(result.format).toBe('raw');
    expect(new TextDecoder().decode((result as { file: Uint8Array }).file)).toBe('{"a":1}');
  });

  it('a paid 200 raw record whose data is a JSON string to download() returns it', async () => {
    const result = await paidRead('download', RAW_STRING);
    expect(result.format).toBe('raw');
    expect(new TextDecoder().decode((result as { file: Uint8Array }).file)).toBe('"x"');
  });
});

describe('review round 4 (#138)', () => {
  it('assetDecimals without asset is rejected (it would rescale the USDC cap)', () => {
    expect(() => client({ maxAmount: '1', assetDecimals: 18 })).toThrow(/only valid together with payment.asset/);
  });

  it('network and v1Network on different chains are rejected (one asset cannot fit both)', () => {
    const asset = '0x2222222222222222222222222222222222222222';
    expect(() =>
      client({ network: 'eip155:8453', v1Network: 'base-sepolia', asset, assetDecimals: 6, maxAmount: '1' }),
    ).toThrow(/drop v1Network|different chains/);
    expect(() =>
      client({ network: 'eip155:8453', asset, assetDecimals: 6, assetDomain: { name: 'Token', version: '1' }, maxAmount: '1' }),
    ).not.toThrow();
  });

  // A header the SDK cannot read is removed, so the library pays v1 from the body too (#209)
  it.each([
    ['undecodable', '%%%not-base64%%%'],
    ['not a JSON object', Buffer.from('[1]').toString('base64')],
    ['over 8192 characters', Buffer.from(JSON.stringify({ x402Version: 2, accepts: [], pad: 'x'.repeat(7000) })).toString('base64')],
  ])('a PAYMENT-REQUIRED header that is %s falls back to the v1 body', async (_name, header) => {
    let sentV1 = false;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (!headers.has('X-PAYMENT') && !headers.has('PAYMENT-SIGNATURE')) {
        seen.push({ method: 'POST', path: '/api/v1/data/', paid: false });
        return Promise.resolve(
          new Response(JSON.stringify({ detail: { x402Version: 1, accepts } }), {
            status: 402,
            headers: { 'PAYMENT-REQUIRED': header },
          }),
        );
      }
      sentV1 = headers.has('X-PAYMENT') && !headers.has('PAYMENT-SIGNATURE');
      return gateway(input, init);
    });
    try {
      await client().upload('hello', { stampId: STAMP });
      expect(payments()).toBe(1);
      expect(sentV1).toBe(true);
    } finally {
      vi.stubGlobal('fetch', gateway);
    }
  });
});

describe('final review (#138)', () => {
  it('a library failure while selecting the payment is a payment error, not a connection error', async () => {
    // A wallet that cannot sign makes the library fail after the SDK approved the 402
    const broken = { ...wallet, signTypedData: () => Promise.reject(new Error('wallet locked')) };
    const error = await new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet: broken } })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe('PAYMENT_FAILED');
    expect(payments()).toBe(0);
  });
});

describe('Web Crypto requirement', () => {
  it('x402 mode without globalThis.crypto fails with a clear configuration error', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    try {
      const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PaymentConfigurationError);
      expect((error as Error).message).toMatch(/Node\.js 20/);
    } finally {
      if (original) Object.defineProperty(globalThis, 'crypto', original);
    }
  });
});

describe('one network setting (#108)', () => {
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

  it("network: 'base' pays the gateway's v1 'base' request in mainnet USDC", async () => {
    accepts = [requirement({ network: 'base', asset: USDC_BASE, extra: USD_COIN })];
    await client({ network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it("network: 'base' still refuses Base Sepolia requests", async () => {
    accepts = [requirement()];
    await expect(client({ network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP })).rejects.toThrow(
      /not the configured x402 v1 network "base"/,
    );
  });

  it("network: 'base' without maxAmount is a configuration error", () => {
    expect(() => client({ network: 'base' })).toThrow(/maxAmount is required/);
  });

  it('a known CAIP-2 network implies its v1 name', async () => {
    accepts = [requirement({ network: 'base', asset: USDC_BASE, extra: USD_COIN })];
    await client({ network: 'eip155:8453', maxAmount: '0.05' }).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it('a gateway on another network is a specific refusal, not a connection error', async () => {
    accepts = [requirement({ network: 'base', asset: USDC_BASE })];
    const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as Error).message).toMatch(/not the configured x402 v1 network "base-sepolia"/);
  });

  it.each([
    [{ network: 'base', v1Network: 'base-sepolia', maxAmount: '1' }, /drop v1Network/],
    [{ network: 'eip155:137', maxAmount: '1' }, /v1Network is required/],
    [{ network: 'mainnet', maxAmount: '1' }, /must be 'base', 'base-sepolia' or a CAIP-2 ID/],
  ])('rejects %j at construction', (config, message) => {
    expect(() => client(config as Partial<X402PaymentConfig>)).toThrow(message);
  });
});

describe('review round 1 (#140)', () => {
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

  it("a config with only v1Network: 'base' (the old mainnet switch) still works", async () => {
    accepts = [requirement({ network: 'base', asset: USDC_BASE, extra: USD_COIN })];
    await client({ v1Network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it('any eip155 chain ID is compared, not only the Base names', () => {
    expect(() => client({ network: 'eip155:137', v1Network: 'base', maxAmount: '1' })).toThrow(/different chains/);
  });

  it.each([['constructor'], ['__proto__'], ['toString']])('a prototype key %j is not a network', (network) => {
    expect(() => client({ network: network as never, maxAmount: '1' })).toThrow(PaymentConfigurationError);
  });

  it.each([[''], ['eip155:8453'], ['Base Mainnet']])('rejects v1Network %j', (v1Network) => {
    expect(() => client({ network: 'base', v1Network, maxAmount: '1' })).toThrow(/v1Network must be an x402 v1 network name/);
  });

  it('accepts any valid CAIP-2 ID (underscores included) and rejects malformed ones', () => {
    expect(() => client({ network: 'starknet:SN_MAIN', v1Network: 'starknet', maxAmount: '1' })).not.toThrow();
    expect(() => client({ network: 'a:b', v1Network: 'x', maxAmount: '1' })).toThrow(/CAIP-2/);
  });

  it('rejects a v1Network that contradicts a known network, or a lone unknown v1Network', () => {
    expect(() => client({ network: 'base', v1Network: 'base-mainnet', maxAmount: '0.1' })).toThrow(/drop v1Network/);
    expect(() => client({ network: 'base-sepolia', v1Network: 'base', maxAmount: '1' })).toThrow(/drop v1Network/);
    expect(() => client({ v1Network: 'polygon', maxAmount: '1' })).toThrow(/payment.network is required/);
  });

  it('a non-string network is rejected, not treated as the default', () => {
    expect(() => client({ network: null as never, v1Network: 'base', maxAmount: '1' })).toThrow(/must be a string/);
  });
});

describe('final review (#140)', () => {
  it("a prototype-key v1Network ('constructor') is refused cleanly at payment time, not a TypeError", async () => {
    accepts = [requirement({ network: 'constructor' })];
    const error = await client({ network: 'eip155:137', v1Network: 'constructor', maxAmount: '1' })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as Error).message).toMatch(/no known USDC/);
  });
});

describe('error handling (#112)', () => {
  it('prefers the top-level x402 body over the deprecated detail copy', async () => {
    detailAccepts = [requirement({ maxAmountRequired: '99000000' })];
    await client().upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it('a pool allowance 429 is not retried in x402 mode and keeps its code', async () => {
    const code = 'DAILY_STAMP_ALLOWANCE_EXHAUSTED';
    const message = 'The daily free allowance of 10 small stamps for this application has been used up.';
    const answer = { status: 429, body: { detail: { code, message }, code, message } };
    beforePayment = [answer, answer, answer];
    const error = await client().acquireStamp().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StampError);
    expect((error as StampError).code).toBe(code);
    expect((error as Error).message).toContain('daily free allowance');
    expect(seen).toHaveLength(1);
  });

  it('a paid attempt answered 402 keeps its message and body', async () => {
    const error402 = 'Payment verification failed: invalid_exact_evm_payload_signature';
    const body = { x402Version: 1, error: error402, accepts, code: 'HTTP_402', message: error402 };
    afterPayment = { status: 402, body };
    const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect((error as Error).message).toContain(error402);
    expect((error as Error).message).not.toMatch(/maxAmountRequired|"accepts"/);
    expect((error as GatewayConnectionError).payment?.paymentSent).toBe(true);
    expect((error as GatewayConnectionError).body).toEqual(body);
    expect(payments()).toBe(1);
  });

  it('a signature the user rejects in the wallet is PAYMENT_REFUSED, not a failure', async () => {
    const rejecting = {
      ...wallet,
      signTypedData: () => Promise.reject(new UserRejectedRequestError(new Error('User rejected the request.'))),
    };
    const error = await new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet: rejecting } })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect((error as Error).message).toMatch(/rejected in the wallet/);
    // The amount as a price, like a 402's; the atomic value stays in `refusals`
    expect((error as Error).message).toContain('0.01 USDC on base-sepolia');
    expect((error as Error).message).not.toContain('10000');
    expect((error as PaymentRefusedError).refusals[0]?.request.amount).toBe('10000');
    expect(payments()).toBe(0);
  });

  it('an ethers v6 ACTION_REJECTED rejection in the wallet is PAYMENT_REFUSED, not a failure (#166)', async () => {
    // Mirrors ethers v6: JsonRpcApiProvider.getRpcError calls
    // makeError('user rejected action', 'ACTION_REJECTED', { action, reason, info }).
    // makeError adds the details to the message, sets `code`, copies the info
    // fields onto the error and sets `shortMessage`. It sets no `cause`; the
    // provider's 4001 error is nested under `info.error`. ethers is not a
    // dependency, so the error is built by hand.
    const providerError = { code: 4001, message: 'MetaMask Tx Signature: User denied transaction signature.' };
    const payload = { method: 'eth_signTypedData_v4', params: [], id: 1, jsonrpc: '2.0' };
    const ethersRejection = Object.assign(
      new Error(
        'user rejected action (action="signTypedData", reason="rejected", ' +
          `info={ "error": ${JSON.stringify(providerError)}, "payload": ${JSON.stringify(payload)} }, ` +
          'code=ACTION_REJECTED, version=6.16.0)',
      ),
      {
        code: 'ACTION_REJECTED',
        action: 'signTypedData',
        reason: 'rejected',
        info: { payload, error: providerError },
        shortMessage: 'user rejected action',
      },
    );
    const rejecting = { ...wallet, signTypedData: () => Promise.reject(ethersRejection) };
    const error = await new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet: rejecting } })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect((error as Error).message).toMatch(/rejected in the wallet/);
    expect(payments()).toBe(0);
  });

  it('a policy refusal names each option without dumping the accepts JSON', async () => {
    accepts = [requirement({ maxAmountRequired: '1000001' })];
    const error = await client().upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as Error).message).not.toMatch(/[{}]|maxAmountRequired|"accepts"|resource/);
    expect((error as PaymentRefusedError).refusals[0]?.request.amount).toBe('1000001');
  });
});

describe('EIP-712 domain of the asset (#143)', () => {
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const TOKEN = '0x2222222222222222222222222222222222222222';
  const TOKEN_DOMAIN = { name: 'Token', version: '1' };

  /** The domains the wallet was asked to sign, in order */
  let signed: Array<Record<string, unknown>>;
  const recording = {
    ...wallet,
    signTypedData: (args: Parameters<typeof wallet.signTypedData>[0]) => {
      signed.push({ ...(args.domain as Record<string, unknown>) });
      return wallet.signTypedData(args);
    },
  };
  const paying = (payment: Partial<X402PaymentConfig> = {}) =>
    new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet: recording, ...payment } });

  beforeEach(() => {
    signed = [];
  });

  async function expectRefusedUnsigned(promise: Promise<unknown>, reason: RegExp): Promise<void> {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect((error as Error).message).toMatch(reason);
    expect(signed).toEqual([]);
    expect(payments()).toBe(0);
  }

  it("Base Sepolia signs with the domain 'USDC' version '2'", async () => {
    await paying().upload('hello', { stampId: STAMP });
    expect(signed).toEqual([{ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_SEPOLIA }]);
    expect(payments()).toBe(1);
  });

  it("Base mainnet signs with the domain 'USD Coin' version '2'", async () => {
    accepts = [requirement({ network: 'base', asset: USDC_BASE, extra: USD_COIN })];
    await paying({ network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP });
    expect(signed).toEqual([{ name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_BASE }]);
    expect(payments()).toBe(1);
  });

  it("refuses Base mainnet USDC offered with the name 'USDC' (the domain of Base Sepolia)", async () => {
    accepts = [requirement({ network: 'base', asset: USDC_BASE, extra: { name: 'USDC', version: '2' } })];
    await expectRefusedUnsigned(
      paying({ network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP }),
      /EIP-712 domain "USDC" version "2" is not the expected "USD Coin" version "2"/,
    );
  });

  it.each([
    ['a wrong name', { name: 'USD Coin', version: '2' }],
    ['a wrong version', { name: 'USDC', version: '1' }],
    ['a name in another case', { name: 'usdc', version: '2' }],
    ['a numeric version', { name: 'USDC', version: 2 }],
  ])('refuses Base Sepolia USDC offered with %s', async (_label, extra) => {
    accepts = [requirement({ extra })];
    await expectRefusedUnsigned(paying().upload('hello', { stampId: STAMP }), /is not the expected "USDC" version "2"/);
  });

  it.each([
    ['no extra', { extra: undefined }],
    ['an empty extra', { extra: {} }],
    ['no version', { extra: { name: 'USDC' } }],
    ['no name', { extra: { version: '2' } }],
  ])('refuses an option with %s before the library sees it', async (_label, overrides) => {
    accepts = [requirement(overrides)];
    await expectRefusedUnsigned(paying().upload('hello', { stampId: STAMP }), /no EIP-712 domain/);
  });

  it('skips an option with the wrong domain and pays the correct one after it', async () => {
    accepts = [requirement({ extra: USD_COIN }), requirement()];
    await paying().upload('hello', { stampId: STAMP });
    expect(signed).toEqual([expect.objectContaining({ name: 'USDC', version: '2' })]);
    expect(payments()).toBe(1);
  });

  it('x402 v2: signs the right domain on both networks and refuses a wrong one', async () => {
    protocol = 2;
    const v2 = (overrides: Record<string, unknown>) => ({
      scheme: 'exact',
      amount: '10000',
      payTo: GATEWAY_PAYTO,
      maxTimeoutSeconds: 60,
      ...overrides,
    });

    accepts = [v2({ network: 'eip155:84532', asset: USDC_SEPOLIA, extra: { name: 'USDC', version: '2' } })];
    await paying().upload('hello', { stampId: STAMP });
    accepts = [v2({ network: 'eip155:8453', asset: USDC_BASE, extra: USD_COIN })];
    await paying({ network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP });
    expect(signed).toEqual([
      expect.objectContaining({ name: 'USDC', version: '2', chainId: 84532 }),
      expect.objectContaining({ name: 'USD Coin', version: '2', chainId: 8453 }),
    ]);
    expect(payments()).toBe(2);

    signed = [];
    seen = [];
    accepts = [v2({ network: 'eip155:8453', asset: USDC_BASE, extra: { name: 'USDC', version: '2' } })];
    await expectRefusedUnsigned(
      paying({ network: 'base', maxAmount: '0.05' }).upload('hello', { stampId: STAMP }),
      /is not the expected "USD Coin" version "2"/,
    );
    accepts = [v2({ network: 'eip155:84532', asset: USDC_SEPOLIA })];
    await expectRefusedUnsigned(paying().upload('hello', { stampId: STAMP }), /no EIP-712 domain/);
  });

  it('a custom asset requires assetDomain, and assetDomain requires a custom asset', () => {
    expect(() => client({ asset: TOKEN, assetDecimals: 18, maxAmount: '1' })).toThrow(/assetDomain is required with payment.asset/);
    expect(() => client({ assetDomain: TOKEN_DOMAIN, maxAmount: '1' })).toThrow(/assetDomain is only valid together with payment.asset/);
    expect(() => client({ asset: TOKEN, assetDecimals: 18, assetDomain: TOKEN_DOMAIN, maxAmount: '1' })).not.toThrow();
  });

  it.each([
    [null],
    ['Token'],
    [{ name: 'Token' }],
    [{ version: '1' }],
    [{ name: '', version: '1' }],
    [{ name: 'Token', version: '' }],
    [{ name: 'Token', version: 1 }],
  ])('rejects assetDomain %j at construction', (assetDomain) => {
    expect(() =>
      client({ asset: TOKEN, assetDecimals: 18, assetDomain: assetDomain as never, maxAmount: '1' }),
    ).toThrow(/payment.assetDomain must be/);
  });

  it('a custom asset signs with its assetDomain and refuses another domain', async () => {
    const config = { asset: TOKEN, assetDecimals: 6, assetDomain: TOKEN_DOMAIN, maxAmount: '1' };
    accepts = [requirement({ asset: TOKEN, extra: TOKEN_DOMAIN })];
    await paying(config).upload('hello', { stampId: STAMP });
    expect(signed).toEqual([{ name: 'Token', version: '1', chainId: 84532, verifyingContract: TOKEN }]);
    expect(payments()).toBe(1);

    signed = [];
    seen = [];
    accepts = [requirement({ asset: TOKEN, extra: { name: 'USDC', version: '2' } })];
    await expectRefusedUnsigned(paying(config).upload('hello', { stampId: STAMP }), /is not the expected "Token" version "1"/);
  });
});

describe('the before-signing hook re-checks the EIP-712 domain (#182)', () => {
  // The 402 offers a correct option, so the first gate (policePaymentRequired)
  // approves it. The library then hands the hook an option with another
  // domain: the case the hook guards against. The real createPaymentPayload
  // runs, with only the extra of each option replaced.
  type PaymentRequired = Parameters<x402Client['createPaymentPayload']>[0];
  /** The real method, read before any spy replaces it */
  const original = Object.getOwnPropertyDescriptor(x402Client.prototype, 'createPaymentPayload')!.value as (
    this: x402Client,
    paymentRequired: PaymentRequired,
  ) => ReturnType<x402Client['createPaymentPayload']>;

  let signed: Array<Record<string, unknown>>;
  const recording = {
    ...wallet,
    signTypedData: (args: Parameters<typeof wallet.signTypedData>[0]) => {
      signed.push({ ...(args.domain as Record<string, unknown>) });
      return wallet.signTypedData(args);
    },
  };
  const paying = () => new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet: recording } });

  /** Replace extra on every option the library sees, then run the real method */
  function selectWithExtra(extra?: Record<string, unknown>) {
    return vi.spyOn(x402Client.prototype, 'createPaymentPayload').mockImplementation(function (
      this: x402Client,
      paymentRequired: PaymentRequired,
    ) {
      const changed = extra ? { ...paymentRequired, accepts: paymentRequired.accepts.map((o) => ({ ...o, extra })) } : paymentRequired;
      return original.call(this, changed);
    });
  }

  const v2 = {
    scheme: 'exact',
    network: 'eip155:84532',
    amount: '10000',
    asset: USDC_SEPOLIA,
    payTo: GATEWAY_PAYTO,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
  };

  beforeEach(() => {
    signed = [];
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([1, 2] as const)('x402 v%i: pays when the library keeps the approved domain (control)', async (version) => {
    protocol = version;
    if (version === 2) accepts = [v2];
    const spy = selectWithExtra(undefined);
    await paying().upload('hello', { stampId: STAMP });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(signed).toEqual([expect.objectContaining({ name: 'USDC', version: '2', chainId: 84532 })]);
    expect(payments()).toBe(1);
  });

  it.each(
    ([1, 2] as const).flatMap((version) => [
      [version, 'a wrong name', { name: 'USD Coin', version: '2' }, /is not the expected "USDC" version "2"/],
      [version, 'a wrong version', { name: 'USDC', version: '1' }, /is not the expected "USDC" version "2"/],
      [version, 'no name', { version: '2' }, /no EIP-712 domain/],
      [version, 'no version', { name: 'USDC' }, /no EIP-712 domain/],
    ] as const),
  )('x402 v%i: refuses a selected option with %s before signing', async (version, _label, extra, reason) => {
    protocol = version;
    if (version === 2) accepts = [v2];
    const spy = selectWithExtra(extra);
    const error = await paying()
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    // The first gate let the option through: the library was asked to create the payment
    expect(spy).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect((error as Error).message).toMatch(reason);
    expect(signed).toEqual([]);
    expect(payments()).toBe(0);
  });
});

describe('a network mismatch names the setting to change (#226)', () => {
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const STAGING = 'https://provenance-gateway.dev.datafund.io';
  const OTHER_CHECKS = "The payment's other checks (such as payTo, maxAmount and onBeforePayment) still apply.";
  const v2 = (overrides: Record<string, unknown> = {}) => ({
    scheme: 'exact',
    network: 'eip155:84532',
    amount: '10000',
    asset: USDC_SEPOLIA,
    payTo: GATEWAY_PAYTO,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
    ...overrides,
  });
  const baseV1 = () => requirement({ network: 'base', asset: USDC_BASE, extra: USD_COIN });
  const baseV2 = () => v2({ network: 'eip155:8453', asset: USDC_BASE, extra: USD_COIN });
  const refusal = async (payment: Partial<X402PaymentConfig> = {}): Promise<PaymentRefusedError> => {
    const error = await client(payment).upload('hello', { stampId: STAMP }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect(payments()).toBe(0);
    return error as PaymentRefusedError;
  };

  it.each([
    ['x402 v1', 1, baseV1()],
    ['x402 v2', 2, baseV2()],
  ] as const)('default config against a Base mainnet gateway (%s): set network base and maxAmount', async (_name, version, option) => {
    protocol = version;
    accepts = [option];
    const error = await refusal();
    expect(error.message).toContain(
      "This gateway asks for payment on 'base' (Base mainnet, eip155:8453, real USDC); payment.network is 'base-sepolia' (eip155:84532). " +
        "To pay there, set payment.network: 'base' and payment.maxAmount (required on mainnet). " +
        `The staging gateway ${STAGING} takes test USDC on Base Sepolia. ` +
        OTHER_CHECKS,
    );
    // No spending value is suggested
    expect(error.message).not.toMatch(/e\.g\./);
    expect(error.refusals).toHaveLength(1);
  });

  it.each([
    ['x402 v1', 1, requirement()],
    ['x402 v2', 2, v2()],
  ] as const)("network 'base' against a Base Sepolia gateway (%s): set network base-sepolia", async (_name, version, option) => {
    protocol = version;
    accepts = [option];
    const error = await refusal({ network: 'base', maxAmount: '0.05' });
    expect(error.message).toContain(
      "This gateway asks for payment on 'base-sepolia' (Base Sepolia, eip155:84532, test USDC); payment.network is 'base' (eip155:8453). " +
        "To pay there, set payment.network: 'base-sepolia'. " +
        OTHER_CHECKS,
    );
    expect(error.message).not.toContain('required on mainnet');
  });

  // Following the hint as written must get past the refusal: apply it to the same 402
  it.each([
    ['v1, default config, base offered', 1, {}, () => [baseV1()]],
    ['v2, default config, base offered', 2, {}, () => [baseV2()]],
    ["v1, network 'base', base-sepolia offered", 1, { network: 'base', maxAmount: '0.05' }, () => [requirement()]],
    ["v2, network 'base', base-sepolia offered", 2, { network: 'base', maxAmount: '0.05' }, () => [v2()]],
    ['v1, default config, polygon and base offered', 1, {}, () => [requirement({ network: 'polygon' }), baseV1()]],
    ['v2, default config, eip155:137 and base offered', 2, {}, () => [v2({ network: 'eip155:137' }), baseV2()]],
    ["v1, network 'eip155:84532' (the default spelled out), base offered", 1, { network: 'eip155:84532' }, () => [baseV1()]],
    ["v2, network 'eip155:8453' with maxAmount, base-sepolia offered", 2, { network: 'eip155:8453', maxAmount: '0.05' }, () => [v2()]],
  ] as const)('the hint, followed, pays: %s', async (_name, version, payment, offers) => {
    protocol = version;
    accepts = offers();
    const error = await refusal(payment as Partial<X402PaymentConfig>);
    const network = /set payment\.network: '([-a-z]+)'/.exec(error.message)?.[1];
    expect(network).toBeDefined();
    // The hint's own settings, and nothing else, applied to the original config
    const advice = /To pay there, ([^.]*(?:\.[a-zA-Z][^.]*)*)\./.exec(error.message)?.[1] ?? '';
    const settings = [...advice.matchAll(/payment\.([a-zA-Z0-9]+)/g)].map((m) => m[1]);
    expect(settings.every((name) => name === 'network' || name === 'maxAmount')).toBe(true);
    const hinted: Partial<X402PaymentConfig> = { ...(payment as Partial<X402PaymentConfig>), network: network as 'base' | 'base-sepolia' };
    if (settings.includes('maxAmount')) hinted.maxAmount ??= '1';
    seen = [];
    accepts = offers();
    await client(hinted).upload('hello', { stampId: STAMP });
    expect(payments()).toBe(1);
  });

  it("the hint addresses only the network: the payment's other checks still apply after it", async () => {
    const payTo = ['0x2222222222222222222222222222222222222222'];
    accepts = [baseV1()];
    const first = await refusal({ payTo });
    expect(first.message).toContain("set payment.network: 'base' and payment.maxAmount");
    expect(first.message).toContain(OTHER_CHECKS);

    seen = [];
    const second = await refusal({ payTo, network: 'base', maxAmount: '1' });
    expect(second.refusals).toHaveLength(1);
    expect(second.refusals[0]!.reasons).toEqual([`recipient ${GATEWAY_PAYTO} is not in payment.payTo`]);
    expect(second.message).not.toContain('asks for payment on');
    expect(second.message).not.toContain(OTHER_CHECKS);
  });

  it('a custom configured network with a Base offer: no hint, the message as before', async () => {
    accepts = [baseV1()];
    const error = await refusal({
      network: 'eip155:137',
      v1Network: 'polygon',
      asset: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      assetDecimals: 6,
      assetDomain: USD_COIN,
      maxAmount: '0.05',
    });
    expect(error.message).toBe(
      `Payment refused before signing: 10000 on base to ${GATEWAY_PAYTO}: network "base" is not the configured x402 v1 network "polygon"`,
    );
  });

  // Following "set payment.network" with v1Network still set is a configuration error
  it.each([
    ["network 'base', v1Network 'base', v1 Sepolia offer", 1, { network: 'base', v1Network: 'base', maxAmount: '0.05' }, () => requirement(), 'base-sepolia', 'x402 v1 network "base"'],
    ["network 'base', v1Network 'base', v2 Sepolia offer", 2, { network: 'base', v1Network: 'base', maxAmount: '0.05' }, () => v2(), 'eip155:84532', 'x402 v2 network "eip155:8453"'],
    ["v1Network 'base' alone, v1 Sepolia offer", 1, { v1Network: 'base', maxAmount: '0.05' }, () => requirement(), 'base-sepolia', 'x402 v1 network "base"'],
    ["v1Network 'base' alone, v2 Sepolia offer", 2, { v1Network: 'base', maxAmount: '0.05' }, () => v2(), 'eip155:84532', 'x402 v2 network "eip155:8453"'],
    ["network 'base-sepolia', v1Network 'base-sepolia', v1 Base offer", 1, { network: 'base-sepolia', v1Network: 'base-sepolia' }, baseV1, 'base', 'x402 v1 network "base-sepolia"'],
    ["v1Network 'base-sepolia' alone, v2 Base offer", 2, { v1Network: 'base-sepolia' }, baseV2, 'eip155:8453', 'x402 v2 network "eip155:84532"'],
    ["network 'eip155:8453', v1Network 'base', v1 Sepolia offer", 1, { network: 'eip155:8453', v1Network: 'base', maxAmount: '0.05' }, () => requirement(), 'base-sepolia', 'x402 v1 network "base"'],
  ] as const)('an explicit v1Network gets no hint, the message as before: %s', async (_name, version, payment, offer, offered, configured) => {
    protocol = version;
    accepts = [offer()];
    const error = await refusal(payment as Partial<X402PaymentConfig>);
    expect(error.message).toBe(
      `Payment refused before signing: 10000 on ${offered} to ${GATEWAY_PAYTO}: network "${offered}" is not the configured ${configured}`,
    );
  });

  it('a custom asset on Base Sepolia gets no hint either', async () => {
    accepts = [baseV1()];
    const error = await refusal({ asset: USDC_SEPOLIA, assetDecimals: 6, assetDomain: { name: 'USDC', version: '2' }, maxAmount: '1' });
    expect(error.message).not.toContain('asks for payment on');
  });

  it('another network only (polygon) gets no hint', async () => {
    accepts = [requirement({ network: 'polygon' })];
    const error = await refusal();
    expect(error.message).not.toContain('asks for payment on');
  });

  it('a configured v1Network longer than 32 characters offered back gets no hint', async () => {
    const long = 'a'.repeat(40);
    accepts = [requirement({ network: long }), baseV1()];
    const error = await refusal({ network: 'eip155:137', v1Network: long, maxAmount: '1' });
    expect(error.message).not.toContain('asks for payment on');
  });

  it('no hint when an option is on the configured network but fails another check', async () => {
    accepts = [baseV1(), requirement({ maxAmountRequired: '1000001' })];
    const error = await refusal();
    expect(error.message).toMatch(/exceeds maxAmount 1/);
    expect(error.message).not.toContain('asks for payment on');
  });

  it.each([
    ['a v1 402 with a CAIP-2 network', 1, requirement({ network: 'eip155:8453', asset: USDC_BASE, extra: USD_COIN })],
    ['a v2 402 with a v1 name', 2, v2({ network: 'base', asset: USDC_BASE, extra: USD_COIN })],
  ] as const)('no hint for %s: changing payment.network would not match it either', async (_name, version, option) => {
    protocol = version;
    accepts = [option];
    const error = await refusal();
    expect(error.message).not.toContain('asks for payment on');
  });

  it('a malformed gateway network adds no hint and is not echoed by it', async () => {
    accepts = [requirement({ network: 'Base Mainnet {"x":1}' }), requirement({ network: 42 })];
    const error = await refusal();
    expect(error.message).not.toContain('asks for payment on');
  });
});

describe('refusal messages show only validated gateway values (#217)', () => {
  const PREFIX = 'Payment refused before signing: ';
  /** MAX_ERROR_TEXT: the cap on gateway text in error messages, as in 'none' mode */
  const CAP = 4096;
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const v2 = (overrides: Record<string, unknown> = {}) => ({
    scheme: 'exact',
    network: 'eip155:84532',
    amount: '10000',
    asset: USDC_SEPOLIA,
    payTo: GATEWAY_PAYTO,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
    ...overrides,
  });
  const refusal = async (payment: Partial<X402PaymentConfig> = {}, w: X402PaymentConfig['wallet'] = wallet): Promise<PaymentRefusedError> => {
    const error = await new ProvenanceClient({ gatewayUrl: 'http://gateway.test', payment: { wallet: w, ...payment } })
      .upload('hello', { stampId: STAMP })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect((error as PaymentRefusedError).code).toBe('PAYMENT_REFUSED');
    expect(payments()).toBe(0);
    return error as PaymentRefusedError;
  };
  const rejecting = {
    ...wallet,
    signTypedData: () => Promise.reject(new UserRejectedRequestError(new Error('User rejected the request.'))),
  };

  /** Each case: name, x402 version, offers, payment config, wallet; messages captured from development (70ee035) */
  const golden: Array<[string, 1 | 2, () => Array<Record<string, unknown>>, Partial<X402PaymentConfig>, 'wallet' | 'rejecting']> = [
    ['v1: above maxAmount', 1, () => [requirement({ maxAmountRequired: '1000001' })], {}, 'wallet'],
    ['v1: a non-USDC asset', 1, () => [requirement({ asset: '0x2222222222222222222222222222222222222222' })], {}, 'wallet'],
    ['v1: no asset', 1, () => [requirement({ asset: undefined })], {}, 'wallet'],
    ['v1: a validity above the bound', 1, () => [requirement({ maxTimeoutSeconds: 3600 })], {}, 'wallet'],
    ['v1: another scheme', 1, () => [requirement({ scheme: 'upto' })], {}, 'wallet'],
    ['v1: polygon', 1, () => [requirement({ network: 'polygon' })], {}, 'wallet'],
    ['v1: base (with the #226 hint)', 1, () => [requirement({ network: 'base', asset: USDC_BASE, extra: { name: 'USD Coin', version: '2' } })], {}, 'wallet'],
    ['v1: the other version\'s network name', 1, () => [requirement({ network: 'eip155:84532' })], {}, 'wallet'],
    ['v1: permit2', 1, () => [requirement({ extra: { name: 'USDC', version: '2', assetTransferMethod: 'permit2' } })], {}, 'wallet'],
    ['v1: a recipient outside payTo', 1, () => [requirement()], { payTo: ['0x3333333333333333333333333333333333333333'] }, 'wallet'],
    ['v1: no recipient, payTo set', 1, () => [requirement({ payTo: '' })], { payTo: ['0x3333333333333333333333333333333333333333'] }, 'wallet'],
    ['v1: another EIP-712 domain', 1, () => [requirement({ extra: { name: 'USD Coin', version: '2' } })], {}, 'wallet'],
    ['v1: an EIP-712 domain name with parentheses', 1, () => [requirement({ extra: { name: 'USD Coin (PoS)', version: '2' } })], {}, 'wallet'],
    ['v1: a numeric domain version', 1, () => [requirement({ extra: { name: 'USDC', version: 2 } })], {}, 'wallet'],
    ['v1: no EIP-712 domain', 1, () => [requirement({ extra: {} })], {}, 'wallet'],
    ['v1: amount and maxAmountRequired disagree', 1, () => [requirement({ amount: '1', maxAmountRequired: '500000000' })], {}, 'wallet'],
    ['v1: two offers', 1, () => [requirement({ maxAmountRequired: '1000001' }), requirement({ network: 'polygon', scheme: 'upto' })], {}, 'wallet'],
    ['v1: onBeforePayment refuses', 1, () => [requirement()], { onBeforePayment: () => false }, 'wallet'],
    ['v1: onBeforePayment throws', 1, () => [requirement()], { onBeforePayment: () => { throw new Error('not today'); } }, 'wallet'],
    ['v1: rejected in the wallet', 1, () => [requirement()], {}, 'rejecting'],
    ['v1: rejected in the wallet, another token', 1, () => [requirement({ asset: '0x2222222222222222222222222222222222222222', extra: { name: 'Token', version: '1' } })], { asset: '0x2222222222222222222222222222222222222222', assetDecimals: 18, assetDomain: { name: 'Token', version: '1' }, maxAmount: '1' }, 'rejecting'],
    ['v2: above maxAmount', 2, () => [v2({ amount: '1000001' })], {}, 'wallet'],
    ['v2: eip155:137', 2, () => [v2({ network: 'eip155:137' })], {}, 'wallet'],
    ['v2: base (with the #226 hint)', 2, () => [v2({ network: 'eip155:8453', asset: USDC_BASE, extra: { name: 'USD Coin', version: '2' } })], {}, 'wallet'],
    ['v2: a v1 name', 2, () => [v2({ network: 'base-sepolia' })], {}, 'wallet'],
    ['v2: a non-USDC asset and a recipient outside payTo', 2, () => [v2({ asset: '0x2222222222222222222222222222222222222222' })], { payTo: ['0x3333333333333333333333333333333333333333'] }, 'wallet'],
    ['v2: rejected in the wallet', 2, () => [v2()], {}, 'rejecting'],
  ];
  // Captured on development (70ee035), before the change
  const GOLDEN: Record<string, string> = {
    "v1: above maxAmount":
      "Payment refused before signing: 1000001 on base-sepolia to 0x1111111111111111111111111111111111111111: amount 1.000001 exceeds maxAmount 1",
    "v1: a non-USDC asset":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: asset 0x2222222222222222222222222222222222222222 is not the expected 0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "v1: no asset":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: asset (none) is not the expected 0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "v1: a validity above the bound":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: validity 3600s exceeds maxTimeoutSeconds 600",
    "v1: another scheme":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: scheme \"upto\" is not 'exact'",
    "v1: polygon":
      "Payment refused before signing: 10000 on polygon to 0x1111111111111111111111111111111111111111: network \"polygon\" is not the configured x402 v1 network \"base-sepolia\"",
    "v1: base (with the #226 hint)":
      "Payment refused before signing: 10000 on base to 0x1111111111111111111111111111111111111111: network \"base\" is not the configured x402 v1 network \"base-sepolia\". This gateway asks for payment on 'base' (Base mainnet, eip155:8453, real USDC); payment.network is 'base-sepolia' (eip155:84532). To pay there, set payment.network: 'base' and payment.maxAmount (required on mainnet). The staging gateway https://provenance-gateway.dev.datafund.io takes test USDC on Base Sepolia. The payment's other checks (such as payTo, maxAmount and onBeforePayment) still apply.",
    "v1: the other version's network name":
      "Payment refused before signing: 10000 on eip155:84532 to 0x1111111111111111111111111111111111111111: network \"eip155:84532\" is not the configured x402 v1 network \"base-sepolia\"",
    "v1: permit2":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: transfer method \"permit2\" is not 'eip3009'",
    "v1: a recipient outside payTo":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: recipient 0x1111111111111111111111111111111111111111 is not in payment.payTo",
    "v1: no recipient, payTo set":
      "Payment refused before signing: 10000 on base-sepolia to ?: recipient (none) is not in payment.payTo",
    "v1: another EIP-712 domain":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: EIP-712 domain \"USD Coin\" version \"2\" is not the expected \"USDC\" version \"2\"",
    "v1: an EIP-712 domain name with parentheses":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: EIP-712 domain \"USD Coin (PoS)\" version \"2\" is not the expected \"USDC\" version \"2\"",
    "v1: a numeric domain version":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: EIP-712 domain \"USDC\" version 2 is not the expected \"USDC\" version \"2\"",
    "v1: no EIP-712 domain":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: no EIP-712 domain (extra.name and extra.version) for the asset; expected \"USDC\" version \"2\"",
    "v1: amount and maxAmountRequired disagree":
      "Payment refused before signing: 500000000 on base-sepolia to 0x1111111111111111111111111111111111111111: amount and maxAmountRequired disagree; amount 500 exceeds maxAmount 1",
    "v1: two offers":
      "Payment refused before signing: 1000001 on base-sepolia to 0x1111111111111111111111111111111111111111: amount 1.000001 exceeds maxAmount 1 | 10000 on polygon to 0x1111111111111111111111111111111111111111: scheme \"upto\" is not 'exact'; network \"polygon\" is not the configured x402 v1 network \"base-sepolia\"",
    "v1: onBeforePayment refuses":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: onBeforePayment refused it",
    "v1: onBeforePayment throws":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: onBeforePayment threw: not today",
    "v1: rejected in the wallet":
      "Payment refused: the signature was rejected in the wallet (0.01 USDC on base-sepolia to 0x1111111111111111111111111111111111111111)",
    "v1: rejected in the wallet, another token":
      "Payment refused: the signature was rejected in the wallet (0.00000000000001 of token 0x2222222222222222222222222222222222222222 on base-sepolia to 0x1111111111111111111111111111111111111111)",
    "v2: above maxAmount":
      "Payment refused before signing: 1000001 on eip155:84532 to 0x1111111111111111111111111111111111111111: amount 1.000001 exceeds maxAmount 1",
    "v2: eip155:137":
      "Payment refused before signing: 10000 on eip155:137 to 0x1111111111111111111111111111111111111111: network \"eip155:137\" is not the configured x402 v2 network \"eip155:84532\"",
    "v2: base (with the #226 hint)":
      "Payment refused before signing: 10000 on eip155:8453 to 0x1111111111111111111111111111111111111111: network \"eip155:8453\" is not the configured x402 v2 network \"eip155:84532\". This gateway asks for payment on 'base' (Base mainnet, eip155:8453, real USDC); payment.network is 'base-sepolia' (eip155:84532). To pay there, set payment.network: 'base' and payment.maxAmount (required on mainnet). The staging gateway https://provenance-gateway.dev.datafund.io takes test USDC on Base Sepolia. The payment's other checks (such as payTo, maxAmount and onBeforePayment) still apply.",
    "v2: a v1 name":
      "Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: network \"base-sepolia\" is not the configured x402 v2 network \"eip155:84532\"",
    "v2: a non-USDC asset and a recipient outside payTo":
      "Payment refused before signing: 10000 on eip155:84532 to 0x1111111111111111111111111111111111111111: asset 0x2222222222222222222222222222222222222222 is not the expected 0x036CbD53842c5426634e7929541eC2318f3dCF7e; recipient 0x1111111111111111111111111111111111111111 is not in payment.payTo",
    "v2: rejected in the wallet":
      "Payment refused: the signature was rejected in the wallet (0.01 USDC on base-sepolia to 0x1111111111111111111111111111111111111111)",
    "hook v1":
      "Payment refused before signing: EIP-712 domain \"USD Coin\" version \"2\" is not the expected \"USDC\" version \"2\"",
    "hook v2":
      "Payment refused before signing: EIP-712 domain \"USD Coin\" version \"2\" is not the expected \"USDC\" version \"2\"",
  };

  it.each(golden)('a well-formed 402 gives the same message as before: %s', async (name, version, offers, payment, w) => {
    protocol = version;
    accepts = offers();
    const error = await refusal(payment, w === 'rejecting' ? rejecting : wallet);
    expect(error.message).toBe(GOLDEN[name]);
  });

  it.each([1, 2] as const)('x402 v%i: the before-signing re-check gives the same message as before (golden)', async (version) => {
    protocol = version;
    if (version === 2) accepts = [v2()];
    const original = Object.getOwnPropertyDescriptor(x402Client.prototype, 'createPaymentPayload')!.value as (
      this: x402Client,
      paymentRequired: { accepts: Array<Record<string, unknown>> },
    ) => unknown;
    vi.spyOn(x402Client.prototype, 'createPaymentPayload').mockImplementation(function (this: x402Client, paymentRequired) {
      const changed = { ...paymentRequired, accepts: paymentRequired.accepts.map((o) => ({ ...o, extra: { name: 'USD Coin', version: '2' } })) };
      return original.call(this, changed as never) as never;
    });
    try {
      const error = await refusal();
      expect(error.message).toBe(GOLDEN[`hook v${version}`]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  /** Hostile text, each carrying EVIL so a leak is easy to find. The long one fits the 8192-character header once base64-encoded. */
  const HOSTILE: Array<[string, unknown]> = [
    ['a newline', 'base-sepolia\nEVIL'],
    ['a control character', 'EVIL\u0007\u001b[31m'],
    ['a long string', 'EVIL'.repeat(1000)],
    ['JSON-like text', '{"EVIL":true,"x":[1,2]}'],
    ['an object', { EVIL: ['x'] }],
    ['an array', ['EVIL']],
    ['a decimal with a separator', '1.5;EVIL'],
    ['parenthesised JSON-like text', '(EVIL {"x":1})'],
  ];
  /** Asserts the message holds no gateway text: no EVIL, newline, control character or JSON braces */
  function expectClean(message: string): void {
    expect(message.startsWith(PREFIX)).toBe(true);
    expect(message.length).toBeLessThanOrEqual(CAP);
    expect(message).not.toContain('EVIL');
    // eslint-disable-next-line no-control-regex
    expect(message).not.toMatch(/[\u0000-\u001f\u007f{}[\]]/);
  }
  const offer = (version: 1 | 2, overrides: Record<string, unknown>) =>
    version === 1
      ? requirement({ ...('amount' in overrides ? { maxAmountRequired: overrides['amount'] } : {}), ...omit(overrides, 'amount') })
      : v2(overrides);
  function omit(o: Record<string, unknown>, key: string): Record<string, unknown> {
    return Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
  }

  // field, how to set it, payment config so its reason shows, the placeholder text expected
  const FIELDS: Array<[string, (v: unknown) => Record<string, unknown>, Partial<X402PaymentConfig>, string[]]> = [
    ['network', (v) => ({ network: v }), {}, [' on ? to ', 'network ? is not the configured']],
    ['payTo', (v) => ({ payTo: v }), { payTo: ['0x3333333333333333333333333333333333333333'] }, [' to ?: ', 'recipient ? is not in payment.payTo']],
    ['asset', (v) => ({ asset: v }), {}, ['asset ? is not the expected']],
    ['amount', (v) => ({ amount: v }), {}, [': ? on ', 'amount ? is not an integer']],
    ['scheme', (v) => ({ scheme: v }), {}, ["scheme ? is not 'exact'"]],
    ['extra.name', (v) => ({ extra: { name: v, version: '2' } }), {}, ['EIP-712 domain ? version "2"']],
    ['extra.version', (v) => ({ extra: { name: 'USDC', version: v } }), {}, ['EIP-712 domain "USDC" version ?']],
    ['extra.assetTransferMethod', (v) => ({ extra: { name: 'USDC', version: '2', assetTransferMethod: v } }), {}, ["transfer method ? is not 'eip3009'"]],
  ];
  // A non-string network, payTo, asset or amount reads as '' (toPaymentRequest), shown as before; skip those pairs
  const NON_STRING_EMPTY = new Set(['network', 'payTo', 'asset', 'amount']);

  it.each(
    ([1, 2] as const).flatMap((version) =>
      FIELDS.flatMap(([field, set, payment, expected]) =>
        HOSTILE.filter(([, value]) => typeof value === 'string' || !NON_STRING_EMPTY.has(field)).map(
          ([label, value]) => [version, field, label, set, value, payment, expected] as const
        )
      )
    )
  )('x402 v%i: a hostile %s (%s) is shown as a placeholder', async (version, _field, _label, set, value, payment, expected) => {
    protocol = version;
    accepts = [offer(version, set(value))];
    const error = await refusal(payment);
    expectClean(error.message);
    for (const text of expected) expect(error.message).toContain(text);
    // The structured array is unchanged: it keeps the request as the gateway sent it
    expect(error.refusals).toHaveLength(1);
  });

  it.each([1, 2] as const)('x402 v%i: refusals[].request still holds the raw gateway values (unchanged)', async (version) => {
    protocol = version;
    const payTo = 'EVIL\n'.repeat(10);
    accepts = [offer(version, { payTo, network: 'EVIL{}' })];
    const error = await refusal();
    expectClean(error.message);
    expect(error.refusals[0]?.request).toMatchObject({ payTo, network: 'EVIL{}' });
  });

  it('the before-signing re-check shows a hostile EIP-712 domain as a placeholder', async () => {
    const original = Object.getOwnPropertyDescriptor(x402Client.prototype, 'createPaymentPayload')!.value as (
      this: x402Client,
      paymentRequired: { accepts: Array<Record<string, unknown>> },
    ) => unknown;
    vi.spyOn(x402Client.prototype, 'createPaymentPayload').mockImplementation(function (this: x402Client, paymentRequired) {
      const extra = { name: 'EVIL\n'.repeat(2000), version: { EVIL: 1 } };
      const changed = { ...paymentRequired, accepts: paymentRequired.accepts.map((o) => ({ ...o, extra })) };
      return original.call(this, changed as never) as never;
    });
    try {
      const error = await refusal();
      expectClean(error.message);
      expect(error.message).toBe(`${PREFIX}EIP-712 domain ? version ? is not the expected "USDC" version "2"`);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a 1 MB v1 body of refused offers gives a capped message that keeps the prefix', async () => {
    accepts = Array.from({ length: 4000 }, () => requirement({ maxAmountRequired: '1000001', description: 'x'.repeat(100) }));
    expect(JSON.stringify(accepts).length).toBeGreaterThan(1_000_000);
    const error = await refusal();
    expectClean(error.message);
    expect(error.message.length).toBe(CAP);
    expect(error.message.endsWith('…')).toBe(true);
    expect(error.refusals).toHaveLength(4000);
  });

  it('a capped message keeps the #226 network hint whole at its end', async () => {
    accepts = Array.from({ length: 200 }, () => requirement({ network: 'base', asset: USDC_BASE, extra: { name: 'USD Coin', version: '2' } }));
    const error = await refusal();
    expectClean(error.message);
    expect(error.message.length).toBeLessThanOrEqual(CAP);
    expect(error.message).toMatch(/…\. This gateway asks for payment on 'base' .* still apply\.$/);
  });

  it.each([
    ['a 1 MB recipient', { payTo: '0x'.padEnd(1_000_000, 'f'), maxTimeoutSeconds: 3600 }, ' to ?: '],
    ['a 1 MB network', { network: 'a'.repeat(1_000_000) }, ' on ? to '],
    ['a 1 MB amount', { maxAmountRequired: '9'.repeat(1_000_000) }, 'amount ? exceeds maxAmount 1'],
    ['a 1 MB scheme', { scheme: 'u'.repeat(1_000_000) }, "scheme ? is not 'exact'"],
  ])('one huge field (%s) gives a short message', async (_label, overrides, expected) => {
    accepts = [requirement(overrides)];
    const error = await refusal();
    expectClean(error.message);
    expect(error.message.length).toBeLessThan(500);
    expect(error.message).toContain(expected);
  });

  it("onBeforePayment's own error text is capped with the rest", async () => {
    const error = await refusal({
      onBeforePayment: () => {
        throw new Error('no '.repeat(5000));
      },
    });
    expect(error.message.startsWith(`${PREFIX}10000 on base-sepolia to ${GATEWAY_PAYTO}: onBeforePayment threw: no no`)).toBe(true);
    expect(error.message.length).toBe(CAP);
  });

  it('a wallet rejection shows a zero-padded amount over 78 digits as a placeholder', async () => {
    // A zero-padded amount over 78 digits is within maxAmount, so it passes the
    // policy, and describePrice() gives no price for it
    const amount = `${'0'.repeat(100)}10000`;
    accepts = [requirement({ maxAmountRequired: amount })];
    const error = await refusal({}, rejecting);
    expect(error.message).toBe(`Payment refused: the signature was rejected in the wallet (? on base-sepolia to ${GATEWAY_PAYTO})`);
    expect(error.refusals[0]?.request.amount).toBe(amount);
  });
});
