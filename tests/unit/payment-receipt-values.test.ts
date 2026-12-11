import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createWalletClient, http, publicActions } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { ProvenanceClient } from '../../src/client.js';
import { GatewayConnectionError, PaymentOutcomeError, PaymentRefusedError, ProvenanceError } from '../../src/errors.js';
import type { ProvenanceClientConfig } from '../../src/types.js';
import { MAX_ERROR_TEXT } from '../../src/utils.js';

// Gateway-reported transaction, payer and nonce (#216), with the REAL
// @x402/fetch + @x402/evm against a stubbed gateway, as payment-receipt.test.ts.
// A malformed value is dropped from the receipt and the attempt, never reaches
// a message, and every message with a payment note stays within MAX_ERROR_TEXT.
// Payments are signed with Hardhat account #0 (a public test key).

const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const wallet = createWalletClient({
  account,
  chain: baseSepolia,
  transport: http('http://127.0.0.1:1'), // never called: signing is local
}).extend(publicActions);

const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const GATEWAY_PAYTO = '0x1111111111111111111111111111111111111111';
const STAMP = 'a'.repeat(64);
const POOL_STAMP = 'c'.repeat(64);
const REFERENCE = 'b'.repeat(64);
// Mixed case: a valid value is kept as received
const TX_UPLOAD = '0x' + 'aB'.repeat(32);
const TX_POOL = '0x' + '2'.repeat(64);
const NONCE = '0x' + '5e'.repeat(32);
const KEY = 'key-216';

/** Raw text a hostile gateway could send; each is searched for in messages by its marker */
const MARK = 'HOSTILE216';
const HOSTILE: Record<string, string> = {
  newline: `0x${'1'.repeat(64)}\n${MARK} injected line`,
  control: `${MARK}\u0001\u001b[31m`,
  long: MARK + 'x'.repeat(10_000),
  'non-hex': '0x' + 'g'.repeat(62) + MARK.slice(0, 2),
  short: '0x' + '1'.repeat(63),
  long64: '0x' + '1'.repeat(65),
  'no 0x': '1'.repeat(64),
  json: `{"transaction":"0x${'1'.repeat(64)}","note":"${MARK}"}`,
};
/** The same cases, restricted to what an HTTP header can carry (no CR, LF or NUL) */
const HEADER_SAFE = Object.entries(HOSTILE).filter(([, v]) => !/[\r\n\0]/.test(v));
/**
 * The same cases for the base64 receipt header. A receipt header over 8192
 * characters counts as absent, so the long value is one that still fits.
 */
const RECEIPT_SAFE = Object.entries({ ...HOSTILE, long: MARK + 'x'.repeat(4500) });

/** Whether a text carries any piece of a hostile value */
const carriesRaw = (text: string, value: string) =>
  text.includes(MARK) || text.includes(value) || text.includes('ggg') || text.includes('\u0001') || /1{63}/.test(text);

const v1Option = (amount = '10000', network = 'base-sepolia') => ({
  scheme: 'exact',
  network,
  maxAmountRequired: amount,
  asset: USDC_SEPOLIA,
  payTo: GATEWAY_PAYTO,
  maxTimeoutSeconds: 60,
  resource: 'http://gateway.test/api/v1/data/',
  description: 'upload',
  mimeType: 'application/json',
  extra: { name: 'USDC', version: '2' },
});

/** The facilitator's SettleResponse, base64-encoded, as the gateway sends it */
function receipt(fields: Record<string, unknown> = {}): string {
  const settle = { success: true, transaction: TX_UPLOAD, network: 'base-sepolia', payer: account.address, errorReason: null, ...fields };
  return Buffer.from(JSON.stringify(settle)).toString('base64');
}

function settled(transaction: string, receiptFields: Record<string, unknown> = {}): Record<string, string> {
  return {
    'X-PAYMENT-RESPONSE': receipt({ transaction, ...receiptFields }),
    'X-Payment-Transaction': transaction,
    'X-Payment-Mode': 'paid',
  };
}

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/** Answer to the paid request, per path */
let answers: Record<string, Answer>;
/** The unpaid 402 body, per path (default: one acceptable v1 option) */
let offers: Record<string, unknown>;
let poolPaid: boolean;
let payments: number;

const UPLOAD = '/api/v1/data/';
const ACQUIRE = '/api/v1/pool/acquire';

const gateway = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const paid = request.headers.has('X-PAYMENT') || request.headers.has('PAYMENT-SIGNATURE');
  const path = new URL(request.url).pathname;
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } }));
  const defaultBody = path === ACQUIRE ? { batch_id: POOL_STAMP, depth: 17, size_name: 'small', fallback_used: false } : { reference: REFERENCE };

  if (request.method === 'GET') {
    return json({ enabled: true, total_stamps: 3, current_levels: {}, reserve_config: {}, low_reserve_warning: false });
  }
  if (path === ACQUIRE && !poolPaid) return json(defaultBody, 200, { 'X-Payment-Mode': 'free-tier' });
  if (!paid) {
    return json(offers[path] ?? { detail: { x402Version: 1, error: 'Payment required', accepts: [v1Option()] } }, 402);
  }
  payments++;
  const answer = answers[path] ?? { status: 200, headers: settled(TX_UPLOAD) };
  return json(answer.body ?? defaultBody, answer.status, answer.headers);
};
vi.stubGlobal('fetch', gateway);

function client(config: Partial<ProvenanceClientConfig> = {}): ProvenanceClient {
  return new ProvenanceClient({
    gatewayUrl: 'http://gateway.test',
    payment: { wallet },
    retry: { maxRetries: 2, baseDelayMs: 1 },
    ...config,
  });
}

const fail = (p: Promise<unknown>) => p.then(
  () => {
    throw new Error('expected a rejection');
  },
  (e: unknown) => e as ProvenanceError
);

/** The gateway's error envelope */
const envelope = (detail: Record<string, unknown>) => ({ detail, code: detail['code'], message: detail['message'] });

beforeEach(() => {
  answers = {};
  offers = {};
  poolPaid = false;
  payments = 0;
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('a malformed transaction or payer is dropped from the receipt (#216)', () => {
  it.each(HEADER_SAFE)('X-Payment-Transaction %s: the receipt\'s valid transaction is used instead', async (_label, value) => {
    answers[UPLOAD] = { status: 200, headers: { ...settled(TX_UPLOAD), 'X-Payment-Transaction': value } };
    const result = await client().upload('hello', { stampId: STAMP });
    expect(result.payment?.transaction).toBe(TX_UPLOAD);
  });

  it.each(RECEIPT_SAFE)('receipt transaction %s: dropped; a valid header still wins', async (_label, value) => {
    answers[UPLOAD] = { status: 200, headers: { 'X-PAYMENT-RESPONSE': receipt({ transaction: value }), 'X-Payment-Mode': 'paid' } };
    const result = await client().upload('hello', { stampId: STAMP });
    expect(result.payment).toBeDefined();
    expect(result.payment?.transaction).toBeUndefined();
    expect(JSON.stringify(result.payment)).not.toContain(MARK);

    answers[UPLOAD] = {
      status: 200,
      headers: { 'X-PAYMENT-RESPONSE': receipt({ transaction: value }), 'X-Payment-Transaction': TX_POOL, 'X-Payment-Mode': 'paid' },
    };
    const withHeader = await client().upload('hello', { stampId: STAMP });
    expect(withHeader.payment?.transaction).toBe(TX_POOL);
  });

  it.each(HEADER_SAFE)('header and receipt both %s: no transaction', async (_label, value) => {
    answers[UPLOAD] = { status: 200, headers: settled(value) };
    const result = await client().upload('hello', { stampId: STAMP });
    expect(result.payment).toBeDefined();
    expect(result.payment?.transaction).toBeUndefined();
  });

  it.each([...RECEIPT_SAFE, ['not an address', '0x' + '1'.repeat(39)]] as const)(
    'receipt payer %s: dropped from the result and from error.payment',
    async (_label, value) => {
      answers[UPLOAD] = { status: 200, headers: settled(TX_UPLOAD, { payer: value }) };
      const result = await client().upload('hello', { stampId: STAMP });
      expect(result.payment?.transaction).toBe(TX_UPLOAD);
      expect(result.payment?.payer).toBeUndefined();

      answers[UPLOAD] = { status: 502, headers: settled(TX_UPLOAD, { payer: value }), body: { detail: 'Bee upload failed' } };
      const error = await fail(client().upload('hello', { stampId: STAMP }));
      expect(error.payment?.transaction).toBe(TX_UPLOAD);
      expect(error.payment?.payer).toBeUndefined();
      expect(JSON.stringify(error.payment)).not.toContain(MARK);
    }
  );
});

describe('errors after payment: no raw transaction or nonce, and at most MAX_ERROR_TEXT (#216)', () => {
  const LONG_MESSAGE = 'Gateway says no. ' + 'z'.repeat(MAX_ERROR_TEXT);

  it.each(Object.entries(HOSTILE))('a 502 whose body names transaction %s', async (_label, value) => {
    answers[UPLOAD] = { status: 502, body: { code: 'DELIVERY_FAILED_AFTER_PAYMENT', message: LONG_MESSAGE, transaction: value } };
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.payment?.transaction).toBeUndefined();
    expect(carriesRaw(error.message, value)).toBe(false);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
    expect(error.message.startsWith('Gateway says no.')).toBe(true);
    // The notes stay whole: the payment flag and the retry advice
    expect(error.message).toContain('(a payment was sent with this request and may have been charged)');
    expect(error.message.endsWith(`To retry without paying twice, call upload() again with idempotencyKey "${KEY}" and stampId "${STAMP}"`)).toBe(true);
  });

  it.each(HEADER_SAFE)('a 502 with X-Payment-Transaction %s', async (_label, value) => {
    answers[UPLOAD] = { status: 502, headers: { 'X-Payment-Transaction': value }, body: { detail: LONG_MESSAGE } };
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error.payment?.transaction).toBeUndefined();
    expect(carriesRaw(error.message, value)).toBe(false);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
  });

  it('a long gateway message with a valid transaction: the payment note keeps the transaction, all within the cap', async () => {
    answers[UPLOAD] = { status: 502, headers: { 'X-Payment-Transaction': TX_UPLOAD }, body: { detail: LONG_MESSAGE } };
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
    expect(error.message).toContain(`… (a payment was sent with this request and may have been charged; transaction ${TX_UPLOAD}).`);
    expect(error.message.endsWith(`call upload() again with idempotencyKey "${KEY}" and stampId "${STAMP}"`)).toBe(true);
  });

  it.each(RECEIPT_SAFE)('a paid 200 of the wrong shape with transaction %s: the contact note names the key', async (_label, value) => {
    answers[UPLOAD] = { status: 200, headers: { 'X-PAYMENT-RESPONSE': receipt({ transaction: value }), 'X-Payment-Mode': 'paid' }, body: {} };
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error.code).toBe('INVALID_RESPONSE');
    expect(error.payment?.transaction).toBeUndefined();
    expect(carriesRaw(error.message, value)).toBe(false);
    expect(error.message).toMatch(/contact the gateway operator with the idempotency key$/);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
  });

  it.each([
    ['IDEMPOTENCY_KEY_SETTLEMENT_UNKNOWN', 'nonce'],
    ['IDEMPOTENCY_KEY_SETTLED_PENDING', 'transaction'],
    ['IDEMPOTENCY_KEY_DELIVERED_NOT_STORED', 'transaction'],
  ] as const)('%s with a hostile %s: dropped, no raw text, within the cap', async (code, field) => {
    for (const value of Object.values(HOSTILE)) {
      answers[UPLOAD] = { status: 409, body: envelope({ code, message: LONG_MESSAGE, [field]: value }) };
      const error = await fail(client().upload('hello', { stampId: STAMP }));
      expect(error).toBeInstanceOf(PaymentOutcomeError);
      expect(error.payment?.[field]).toBeUndefined();
      expect(carriesRaw(error.message, value)).toBe(false);
      expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
      expect(error.message).toContain(' Gateway: Gateway says no.');
    }
  });

  it('a hostile X-Payment-Transaction on a stop code: the body\'s valid transaction is used', async () => {
    answers[UPLOAD] = {
      status: 409,
      headers: { 'X-Payment-Transaction': HOSTILE['long']! },
      body: envelope({ code: 'IDEMPOTENCY_KEY_SETTLED_PENDING', message: 'Paid.', transaction: TX_POOL }),
    };
    const error = await fail(client().upload('hello', { stampId: STAMP }));
    expect(error.payment?.transaction).toBe(TX_POOL);
    expect(error.message).toContain(`was paid (transaction ${TX_POOL})`);
  });

  it('a long gateway message on a stop code with a valid nonce: the guidance stays whole, the gateway text is cut', async () => {
    answers[UPLOAD] = { status: 409, body: envelope({ code: 'IDEMPOTENCY_KEY_SETTLEMENT_UNKNOWN', message: LONG_MESSAGE, nonce: NONCE }) };
    const error = await fail(client().upload('hello', { stampId: STAMP }));
    expect(error.payment?.nonce).toBe(NONCE);
    expect(error.message.length).toBe(MAX_ERROR_TEXT);
    expect(error.message.startsWith(
      `The first attempt's payment may or may not have been collected (authorization nonce ${NONCE}). Check it on-chain before paying again. Gateway: Gateway says no. zzz`
    )).toBe(true);
    expect(error.message.endsWith('z…')).toBe(true);
  });
});

describe('the paid pool stamp note on a refused upload (#216, review of #255)', () => {
  /** A refused upload after a paid pool stamp; the stamp's receipt has `transaction` */
  async function refusedAfterPaidStamp(headers: Record<string, string>) {
    poolPaid = true;
    answers[ACQUIRE] = { status: 200, headers };
    let approvals = 0;
    const error = await fail(
      client({ payment: { wallet, payForPool: true, onBeforePayment: () => ++approvals === 1 } }).upload('hello')
    );
    expect(payments).toBe(1); // the stamp only
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect(error.stampId).toBe(POOL_STAMP);
    expect(error.stampPayment).toBeDefined();
    return error;
  }

  it.each(HEADER_SAFE)('pool transaction %s in the header and the receipt: no raw text, within the cap', async (_label, value) => {
    const error = await refusedAfterPaidStamp(settled(value));
    expect(error.stampPayment?.transaction).toBeUndefined();
    expect(carriesRaw(error.message, value)).toBe(false);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
    expect(error.message.startsWith('Payment refused')).toBe(true);
    expect(error.message).toContain(`The pool stamp was paid for: to use it instead of paying for another, call upload() again with stampId "${POOL_STAMP}"`);
  });

  it.each(RECEIPT_SAFE)('pool receipt transaction %s (no header): dropped', async (_label, value) => {
    const error = await refusedAfterPaidStamp({ 'X-PAYMENT-RESPONSE': receipt({ transaction: value }), 'X-Payment-Mode': 'paid' });
    expect(error.stampPayment?.transaction).toBeUndefined();
    expect(carriesRaw(error.message, value)).toBe(false);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
  });

  it('a refusal at the 4096-character cap: the pool stamp note stays whole and the message stays within the cap', async () => {
    // Many unacceptable options make the refusal text reach the #217 cap before the note
    offers[UPLOAD] = { detail: { x402Version: 1, error: 'Payment required', accepts: Array.from({ length: 200 }, () => v1Option('10000', 'base')) } };
    poolPaid = true;
    answers[ACQUIRE] = { status: 200, headers: settled(TX_POOL) };
    // The #226 network hint, as the same refusal without a pool stamp shows it
    const alone = (await fail(client().upload('hello', { stampId: STAMP }))).message;
    const hint = alone.slice(alone.indexOf(`. This gateway asks for payment on 'base'`));
    expect(hint.length).toBeGreaterThan(200);
    const error = await fail(client({ payment: { wallet, payForPool: true } }).upload('hello'));
    expect(error).toBeInstanceOf(PaymentRefusedError);
    expect(error.message.length).toBe(MAX_ERROR_TEXT);
    expect(error.message.startsWith('Payment refused before signing: ')).toBe(true);
    // The hint and the note show whole; the summary before them is cut
    expect(error.message.endsWith(
      `…${hint} The pool stamp was paid for (transaction ${TX_POOL}): to use it instead of paying for another, call upload() again with stampId "${POOL_STAMP}"`
    )).toBe(true);
  });
});

describe('a paid 402 with a long gateway message keeps the price whole (#216, review of #258)', () => {
  const PRICE = ' (price: 0.01 USDC on base-sepolia)';
  const LONG_ERROR = 'Payment invalid. ' + 'e'.repeat(6000);
  const paid402 = (extra: Record<string, unknown> = {}): Answer => ({
    status: 402,
    headers: { 'X-Payment-Transaction': TX_POOL },
    body: { detail: { x402Version: 1, error: LONG_ERROR, accepts: [v1Option()], ...extra } },
  });

  it('upload(): the price, the payment note and the retry advice show whole', async () => {
    answers[UPLOAD] = paid402();
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error.payment?.transaction).toBe(TX_POOL);
    expect(error.message.length).toBe(MAX_ERROR_TEXT);
    expect(error.message.startsWith('Payment invalid. eee')).toBe(true);
    expect(error.message.endsWith(
      `e…${PRICE} (a payment was sent with this request and may have been charged; transaction ${TX_POOL}). ` +
        `To retry without paying twice, call upload() again with idempotencyKey "${KEY}" and stampId "${STAMP}"`
    )).toBe(true);
  });

  it('acquireStamp() with a suggestion: the price, the suggestion, the payment note and the retry advice show whole', async () => {
    poolPaid = true;
    answers[ACQUIRE] = paid402({ suggestion: 'Try later.' });
    const error = await fail(client({ payment: { wallet, payForPool: true } }).acquireStamp('small', { idempotencyKey: KEY }));
    expect(error.payment?.transaction).toBe(TX_POOL);
    expect(error.message.length).toBe(MAX_ERROR_TEXT);
    expect(error.message.startsWith('Payment invalid. eee')).toBe(true);
    expect(error.message.endsWith(
      `e… Try later.${PRICE} (a payment was sent with this request and may have been charged; transaction ${TX_POOL}). ` +
        `To retry without paying twice, call acquireStamp() again with idempotencyKey "${KEY}"`
    )).toBe(true);
  });
});

describe('a paid 402 stop code keeps the price whole (#216, review of #258)', () => {
  it('IDEMPOTENCY_KEY_SETTLED_PENDING on a 402 with a 7000-character message: the guidance and the price show whole', async () => {
    answers[UPLOAD] = {
      status: 402,
      headers: { 'X-Payment-Transaction': TX_POOL },
      body: { x402Version: 1, code: 'IDEMPOTENCY_KEY_SETTLED_PENDING', message: 'Paid. ' + 'p'.repeat(7000), accepts: [v1Option()] },
    };
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error).toBeInstanceOf(PaymentOutcomeError);
    expect(error.message.length).toBe(MAX_ERROR_TEXT);
    expect(error.message.startsWith(
      `The first attempt was paid (transaction ${TX_POOL}) but its result is not available. Contact the gateway operator for the result; refunds should not be expected. Gateway: Paid. ppp`
    )).toBe(true);
    expect(error.message.endsWith('p… (price: 0.01 USDC on base-sepolia)')).toBe(true);
  });
});

describe('a suggestion that fits until the retry advice is added (#216, review of #258)', () => {
  const NOTE = ` (a payment was sent with this request and may have been charged; transaction ${TX_POOL})`;
  const ADVICE = `. To retry without paying twice, call acquireStamp() again with idempotencyKey "${KEY}"`;

  it('a short message and a 3900-character suggestion: the suggestion is cut and moved before the notes', async () => {
    poolPaid = true;
    answers[ACQUIRE] = {
      status: 502,
      headers: { 'X-Payment-Transaction': TX_POOL },
      body: envelope({ code: 'POOL_FAILED', message: 'No', suggestion: 'U'.repeat(3900) }),
    };
    const error = await fail(client({ payment: { wallet, payForPool: true } }).acquireStamp('small', { idempotencyKey: KEY }));
    expect(error.message).toBe(`No. ${'U'.repeat(1023)}…${NOTE}${ADVICE}`);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
  });

  it('a 2000-character message with a price and a 1900-character suggestion: the price, the notes and the message start show whole', async () => {
    poolPaid = true;
    answers[ACQUIRE] = {
      status: 402,
      headers: { 'X-Payment-Transaction': TX_POOL },
      body: { detail: { x402Version: 1, error: 'M'.repeat(2000), accepts: [v1Option()], suggestion: 'S'.repeat(1900) } },
    };
    const error = await fail(client({ payment: { wallet, payForPool: true } }).acquireStamp('small', { idempotencyKey: KEY }));
    expect(error.message).toBe(`${'M'.repeat(2000)}. ${'S'.repeat(1023)}… (price: 0.01 USDC on base-sepolia)${NOTE}${ADVICE}`);
    expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_TEXT);
  });
});

describe('a paid pool error with a gateway suggestion (#216, review of #258)', () => {
  const NOTE = ` (a payment was sent with this request and may have been charged; transaction ${TX_POOL})`;

  it('a long message: the payment note and the retry advice show whole, with the suggestion, within the cap', async () => {
    poolPaid = true;
    answers[ACQUIRE] = {
      status: 502,
      headers: { 'X-Payment-Transaction': TX_POOL },
      body: envelope({ code: 'POOL_FAILED', message: 'Gateway says no. ' + 'z'.repeat(MAX_ERROR_TEXT), suggestion: 'Try later.' }),
    };
    const error = await fail(client({ payment: { wallet, payForPool: true } }).acquireStamp('small', { idempotencyKey: KEY }));
    expect(error.code).toBe('POOL_FAILED');
    expect(error.payment?.transaction).toBe(TX_POOL);
    expect(error.message.length).toBe(MAX_ERROR_TEXT);
    expect(error.message.startsWith('Gateway says no. zzz')).toBe(true);
    expect(error.message.endsWith(
      `z… Try later.${NOTE}. To retry without paying twice, call acquireStamp() again with idempotencyKey "${KEY}"`
    )).toBe(true);
  });

  it('a 6000-character suggestion on IDEMPOTENCY_KEY_REUSED: the payment note shows whole within the cap', async () => {
    poolPaid = true;
    const suggestion = 'Use a new key. ' + 's'.repeat(6000);
    answers[ACQUIRE] = {
      status: 409,
      headers: { 'X-Payment-Transaction': TX_POOL },
      body: envelope({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'Key reused.', suggestion }),
    };
    const error = await fail(client({ payment: { wallet, payForPool: true } }).acquireStamp('small', { idempotencyKey: KEY }));
    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.payment?.transaction).toBe(TX_POOL);
    expect(error.message.length).toBe(
      'Key reused. '.length + 1024 + ' (the gateway did not charge the payment sent with this request)'.length
    );
    expect(error.message).toBe(
      `Key reused. ${suggestion.slice(0, 1023)}… (the gateway did not charge the payment sent with this request)`
    );
  });
});

/*
 * Goldens: valid values give the same fields and messages as before #216.
 * The expected strings were captured from e74314e (the base of #216).
 */
describe('valid values are reported exactly as before (#216 goldens)', () => {
  it('success receipts: upload payment and stampPayment', async () => {
    poolPaid = true;
    answers[ACQUIRE] = { status: 200, headers: settled(TX_POOL) };
    const result = await client({ payment: { wallet, payForPool: true } }).upload('hello');
    expect(result.payment).toEqual({
      transaction: TX_UPLOAD,
      network: 'base-sepolia',
      payer: account.address,
      amount: '10000',
      amountDecimal: '0.01',
      asset: USDC_SEPOLIA,
    });
    expect(result.stampPayment).toEqual({ ...result.payment, transaction: TX_POOL });
  });

  it('the three stop-code messages', async () => {
    answers[UPLOAD] = { status: 409, body: envelope({ code: 'IDEMPOTENCY_KEY_SETTLEMENT_UNKNOWN', message: 'Unknown.', nonce: NONCE }) };
    const unknown = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(unknown.message).toBe(
      `The first attempt's payment may or may not have been collected (authorization nonce ${NONCE}). Check it on-chain before paying again. Gateway: Unknown.`
    );
    expect(unknown.payment).toEqual({ paymentSent: true, idempotencyKey: KEY, nonce: NONCE, stampId: STAMP });

    answers[UPLOAD] = {
      status: 409,
      headers: { 'X-Payment-Transaction': TX_UPLOAD },
      body: envelope({ code: 'IDEMPOTENCY_KEY_SETTLED_PENDING', message: 'Paid.', transaction: TX_POOL }),
    };
    const pending = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(pending.message).toBe(
      `The first attempt was paid (transaction ${TX_UPLOAD}) but its result is not available. Contact the gateway operator for the result; refunds should not be expected. Gateway: Paid.`
    );
    expect(pending.payment?.transaction).toBe(TX_UPLOAD);

    answers[UPLOAD] = { status: 409, body: envelope({ code: 'IDEMPOTENCY_KEY_DELIVERED_NOT_STORED', message: 'Delivered.', transaction: TX_POOL }) };
    const delivered = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(delivered.message).toBe(
      `The first attempt succeeded and was paid once (transaction ${TX_POOL}), but the gateway kept no copy of its response. Do not pay for it again. Gateway: Delivered.`
    );
  });

  it('the GatewayConnectionError payment suffix and the retry advice', async () => {
    answers[UPLOAD] = { status: 502, headers: settled(TX_UPLOAD), body: { detail: 'Bee upload failed' } };
    const error = await fail(client().upload('hello', { stampId: STAMP, idempotencyKey: KEY }));
    expect(error.message).toBe(
      `Bee upload failed (a payment was sent with this request and may have been charged; transaction ${TX_UPLOAD}). ` +
        `To retry without paying twice, call upload() again with idempotencyKey "${KEY}" and stampId "${STAMP}"`
    );
    expect(error.payment).toEqual({
      paymentSent: true,
      transaction: TX_UPLOAD,
      network: 'base-sepolia',
      payer: account.address,
      amount: '10000',
      amountDecimal: '0.01',
      asset: USDC_SEPOLIA,
      idempotencyKey: KEY,
      stampId: STAMP,
    });
  });

  it('the contact note for a paid 200 of the wrong shape, with the pool stamp note', async () => {
    poolPaid = true;
    answers[ACQUIRE] = { status: 200, headers: settled(TX_POOL) };
    answers[UPLOAD] = { status: 200, headers: settled(TX_UPLOAD), body: {} };
    const error = await fail(client({ payment: { wallet, payForPool: true } }).upload('hello', { idempotencyKey: KEY }));
    expect(error.message).toBe(
      'Invalid response from gateway: expected a JSON object with a "reference" of 64 or 128 hex characters ' +
        '(a payment was sent with this request and may have been charged). The gateway itself sent this answer, ' +
        `so calling upload() again with idempotencyKey "${KEY}" does not return a valid answer. The payment may have been taken: ` +
        `contact the gateway operator with transaction ${TX_UPLOAD}. The pool stamp can still be used: to upload without buying another, ` +
        `call upload() again with stampId "${POOL_STAMP}" and a new idempotencyKey`
    );
  });

  it('a paid pool error with a suggestion: the payment note, the suggestion and the retry advice', async () => {
    poolPaid = true;
    answers[ACQUIRE] = {
      status: 502,
      headers: { 'X-Payment-Transaction': TX_POOL },
      body: envelope({ code: 'POOL_FAILED', message: 'Pool failed', suggestion: 'Try later.' }),
    };
    const error = await fail(client({ payment: { wallet, payForPool: true } }).acquireStamp('small', { idempotencyKey: KEY }));
    expect(error.message).toBe(
      `Pool failed (a payment was sent with this request and may have been charged; transaction ${TX_POOL}). Try later. ` +
        `To retry without paying twice, call acquireStamp() again with idempotencyKey "${KEY}"`
    );
  });

  it('the pool stamp note on a refused upload', async () => {
    poolPaid = true;
    answers[ACQUIRE] = { status: 200, headers: settled(TX_POOL) };
    let approvals = 0;
    const error = await fail(
      client({ payment: { wallet, payForPool: true, onBeforePayment: () => ++approvals === 1 } }).upload('hello')
    );
    expect(error.message).toBe(
      'Payment refused before signing: 10000 on base-sepolia to 0x1111111111111111111111111111111111111111: onBeforePayment refused it. ' +
        `The pool stamp was paid for (transaction ${TX_POOL}): to use it instead of paying for another, call upload() again with stampId "${POOL_STAMP}"`
    );
  });
});
