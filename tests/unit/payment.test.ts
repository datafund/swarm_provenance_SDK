import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockEvmV1 = () => ({
  ExactEvmSchemeV1: class {
    constructor(public signer: unknown) {}
  },
});


// A 402 option the default policy accepts: Base Sepolia USDC, 0.01, 60 s
const VALID_V1_REQUIREMENT = {
  scheme: 'exact',
  network: 'base-sepolia',
  maxAmountRequired: '10000',
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  payTo: '0x1111111111111111111111111111111111111111',
  maxTimeoutSeconds: 60,
  resource: 'http://test.com',
  description: '',
  mimeType: 'application/json',
  extra: { name: 'USDC', version: '2' },
};

describe('createX402Fetch', () => {
  const mockWallet = {
    address: '0x1234567890abcdef1234567890abcdef12345678' as `0x${string}`,
    signTypedData: vi.fn().mockResolvedValue('0xsig' as `0x${string}`),
    readContract: vi.fn().mockResolvedValue(0n),
  };

  beforeEach(() => {
    vi.resetModules();
  });

  it('should throw PaymentConfigurationError when @x402/fetch is missing', async () => {
    vi.doMock('@x402/fetch', () => {
      throw new Error('Cannot find module');
    });

    const { createX402Transport } = await import('../../src/payment.js');

    try {
      (await createX402Transport({ wallet: mockWallet })).fetchFor({ paid: false });
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as Error).name).toBe('PaymentConfigurationError');
      expect((error as Error).message).toContain('@x402/fetch is required');
    }
  });

  it('should throw PaymentConfigurationError when @x402/evm is missing', async () => {
    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register() { return this; }
        registerV1() { return this; }
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn(),
    }));
    vi.doMock('@x402/evm', () => {
      throw new Error('Cannot find module');
    });

    const { createX402Transport } = await import('../../src/payment.js');

    try {
      (await createX402Transport({ wallet: mockWallet })).fetchFor({ paid: false });
      expect.fail('Should have thrown');
    } catch (error) {
      expect((error as Error).name).toBe('PaymentConfigurationError');
      expect((error as Error).message).toContain('@x402/evm is required');
    }
  });

  it('should create wrapped fetch when both packages are available', async () => {
    const mockWrappedFetch = vi.fn();
    const mockRegister = vi.fn().mockReturnThis();
    const mockRegisterV1 = vi.fn().mockReturnThis();

    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register = mockRegister;
        registerV1 = mockRegisterV1;
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn().mockReturnValue(mockWrappedFetch),
    }));
    vi.doMock('@x402/evm', () => ({
      ExactEvmScheme: class {
        constructor(public signer: unknown) {}
      },
    }));
    vi.doMock('@x402/evm/v1', mockEvmV1);

    const { createX402Transport } = await import('../../src/payment.js');
    const result = (await createX402Transport({ wallet: mockWallet })).fetchFor({ paid: false });

    expect(result).toBeTypeOf('function');
    expect(mockRegister).toHaveBeenCalledWith('eip155:84532', expect.any(Object));
    expect(mockRegisterV1).toHaveBeenCalledWith('base-sepolia', expect.any(Object));
  });

  it('should use custom network when provided', async () => {
    const mockRegister = vi.fn().mockReturnThis();
    const mockRegisterV1 = vi.fn().mockReturnThis();

    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register = mockRegister;
        registerV1 = mockRegisterV1;
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn().mockReturnValue(vi.fn()),
    }));
    vi.doMock('@x402/evm', () => ({
      ExactEvmScheme: class {
        constructor(public signer: unknown) {}
      },
    }));
    vi.doMock('@x402/evm/v1', mockEvmV1);

    const { createX402Transport } = await import('../../src/payment.js');
    (await createX402Transport({ wallet: mockWallet, network: 'eip155:8453', maxAmount: '0.50' })).fetchFor({ paid: false });

    expect(mockRegister).toHaveBeenCalledWith('eip155:8453', expect.any(Object));
  });

  it('should pass wallet to ExactEvmScheme constructor', async () => {
    let capturedSigner: unknown;

    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register() { return this; }
        registerV1() { return this; }
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn().mockReturnValue(vi.fn()),
    }));
    vi.doMock('@x402/evm', () => ({
      ExactEvmScheme: class {
        constructor(signer: unknown) {
          capturedSigner = signer;
        }
      },
    }));
    vi.doMock('@x402/evm/v1', mockEvmV1);

    const { createX402Transport } = await import('../../src/payment.js');
    (await createX402Transport({ wallet: mockWallet })).fetchFor({ paid: false });

    expect(capturedSigner).toBe(mockWallet);
  });

  it.each([undefined, null])('should resolve address from wallet.account when wallet.address is %s', async (missing) => {
    const walletWithoutAddress = {
      address: missing as unknown as `0x${string}`,
      account: { address: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as `0x${string}` },
      signTypedData: vi.fn().mockResolvedValue('0xsig' as `0x${string}`),
      readContract: vi.fn().mockResolvedValue(0n),
    };

    let capturedSigner: Record<string, unknown> | undefined;

    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register() { return this; }
        registerV1() { return this; }
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn().mockReturnValue(vi.fn()),
    }));
    vi.doMock('@x402/evm', () => ({
      ExactEvmScheme: class {
        constructor(signer: Record<string, unknown>) {
          capturedSigner = signer;
        }
      },
    }));
    vi.doMock('@x402/evm/v1', mockEvmV1);

    const { createX402Transport } = await import('../../src/payment.js');
    (await createX402Transport({ wallet: walletWithoutAddress as never })).fetchFor({ paid: false });

    expect(capturedSigner?.address).toBe('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
  });

  it('should normalize 402 responses that wrap x402 payload in detail', async () => {
    let capturedFetch: typeof fetch | undefined;

    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register() { return this; }
        registerV1() { return this; }
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn().mockImplementation((fetchFn: typeof fetch) => {
        capturedFetch = fetchFn;
        return fetchFn;
      }),
    }));
    vi.doMock('@x402/evm', () => ({
      ExactEvmScheme: class {
        constructor(public signer: unknown) {}
      },
    }));
    vi.doMock('@x402/evm/v1', mockEvmV1);

    const x402Body = { x402Version: 1, accepts: [VALID_V1_REQUIREMENT] };
    const wrappedBody = { detail: x402Body };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(wrappedBody), { status: 402, headers: { 'content-type': 'application/json' } })
    ));

    const { createX402Transport } = await import('../../src/payment.js');
    (await createX402Transport({ wallet: mockWallet })).fetchFor({ paid: false });

    expect(capturedFetch).toBeDefined();
    const response = await capturedFetch!('http://test.com', {});
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['x402Version']).toBe(1);
    expect(body['accepts']).toEqual([VALID_V1_REQUIREMENT]);
    expect(body['detail']).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it('should pass through 402 responses with top-level x402Version unchanged', async () => {
    let capturedFetch: typeof fetch | undefined;

    vi.doMock('@x402/fetch', () => ({
      x402Client: class {
        register() { return this; }
        registerV1() { return this; }
        onBeforePaymentCreation() { return this; }
        onPaymentCreationFailure() { return this; }
      },
      wrapFetchWithPayment: vi.fn().mockImplementation((fetchFn: typeof fetch) => {
        capturedFetch = fetchFn;
        return fetchFn;
      }),
    }));
    vi.doMock('@x402/evm', () => ({
      ExactEvmScheme: class {
        constructor(public signer: unknown) {}
      },
    }));
    vi.doMock('@x402/evm/v1', mockEvmV1);

    const x402Body = { x402Version: 1, accepts: [VALID_V1_REQUIREMENT] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(x402Body), { status: 402, headers: { 'content-type': 'application/json' } })
    ));

    const { createX402Transport } = await import('../../src/payment.js');
    (await createX402Transport({ wallet: mockWallet })).fetchFor({ paid: false });

    const response = await capturedFetch!('http://test.com', {});
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['x402Version']).toBe(1);
    expect(body['accepts']).toEqual([VALID_V1_REQUIREMENT]);

    vi.unstubAllGlobals();
  });
});

describe('networkName: one network format in receipts and prices (#159)', () => {
  it('names every network the x402 v1 way, through the configured pair first', async () => {
    const { networkName, resolvePaymentPolicy } = await import('../../src/payment.js');
    const wallet = {
      address: '0x1234567890abcdef1234567890abcdef12345678' as `0x${string}`,
      signTypedData: vi.fn(),
      readContract: vi.fn(),
    };
    expect(networkName('eip155:84532')).toBe('base-sepolia');
    expect(networkName('eip155:8453')).toBe('base');
    expect(networkName('base-sepolia')).toBe('base-sepolia');
    expect(networkName('polygon')).toBe('polygon');
    expect(networkName('eip155:137')).toBe('eip155:137');
    const polygon = resolvePaymentPolicy({
      wallet,
      network: 'eip155:137',
      v1Network: 'polygon',
      asset: '0x2222222222222222222222222222222222222222',
      assetDecimals: 6,
      assetDomain: { name: 'Token', version: '1' },
      maxAmount: '1',
    });
    expect(networkName('eip155:137', polygon)).toBe('polygon');
    for (const bad of ['', 'Base Sepolia', '<b>', 'x'.repeat(40), 42, undefined, null]) {
      expect(networkName(bad)).toBeUndefined();
    }
  });
});

describe('checkPaymentRequest reasons show only validated gateway values (#217)', () => {
  const wallet = {
    address: '0x1234567890abcdef1234567890abcdef12345678' as `0x${string}`,
    signTypedData: vi.fn(),
    readContract: vi.fn(),
  };
  const PAY_TO = '0x3333333333333333333333333333333333333333';
  async function reasonsFor(overrides: Record<string, unknown>): Promise<string[]> {
    const { checkPaymentRequest, resolvePaymentPolicy, toPaymentRequest } = await import('../../src/payment.js');
    const policy = resolvePaymentPolicy({ wallet, payTo: [PAY_TO] });
    const requirement = { ...VALID_V1_REQUIREMENT, payTo: PAY_TO, ...overrides };
    return checkPaymentRequest(
      toPaymentRequest(1, requirement),
      requirement['extra'] as Record<string, unknown> | undefined,
      policy,
      requirement
    );
  }
  const HOSTILE = ['EVIL\nline', 'EVIL\u0000', 'EVIL'.repeat(5000), '{"EVIL":1}'];

  // field overrides for a valid value and for a hostile one; the reason for each (development's text for the valid one)
  const REASONS: Array<[string, Record<string, unknown>, string, (v: unknown) => Record<string, unknown>, string]> = [
    ['scheme', { scheme: 'upto' }, `scheme "upto" is not 'exact'`, (v) => ({ scheme: v }), `scheme ? is not 'exact'`],
    [
      'network',
      { network: 'polygon' },
      'network "polygon" is not the configured x402 v1 network "base-sepolia"',
      (v) => ({ network: v }),
      'network ? is not the configured x402 v1 network "base-sepolia"',
    ],
    [
      'asset',
      { asset: '0x2222222222222222222222222222222222222222' },
      'asset 0x2222222222222222222222222222222222222222 is not the expected 0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      (v) => ({ asset: v }),
      'asset ? is not the expected 0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    ],
    // An amount that is not an integer is never well formed: always the placeholder
    ['amount (not an integer)', { maxAmountRequired: '' }, 'amount ? is not an integer', (v) => ({ maxAmountRequired: v }), 'amount ? is not an integer'],
    [
      'amount (exceeds)',
      { maxAmountRequired: '1000001' },
      'amount 1.000001 exceeds maxAmount 1',
      () => ({ maxAmountRequired: '9'.repeat(79) }),
      'amount ? exceeds maxAmount 1',
    ],
    [
      'recipient',
      { payTo: '0x1111111111111111111111111111111111111111' },
      'recipient 0x1111111111111111111111111111111111111111 is not in payment.payTo',
      (v) => ({ payTo: v }),
      'recipient ? is not in payment.payTo',
    ],
    [
      'transfer method',
      { extra: { name: 'USDC', version: '2', assetTransferMethod: 'permit2' } },
      `transfer method "permit2" is not 'eip3009'`,
      (v) => ({ extra: { name: 'USDC', version: '2', assetTransferMethod: v } }),
      `transfer method ? is not 'eip3009'`,
    ],
    [
      'EIP-712 domain name',
      { extra: { name: 'USD Coin', version: '2' } },
      'EIP-712 domain "USD Coin" version "2" is not the expected "USDC" version "2"',
      (v) => ({ extra: { name: v, version: '2' } }),
      'EIP-712 domain ? version "2" is not the expected "USDC" version "2"',
    ],
    [
      'EIP-712 domain version',
      { extra: { name: 'USDC', version: 2 } },
      'EIP-712 domain "USDC" version 2 is not the expected "USDC" version "2"',
      (v) => ({ extra: { name: 'USDC', version: v } }),
      'EIP-712 domain "USDC" version ? is not the expected "USDC" version "2"',
    ],
  ];

  it.each(REASONS)('%s: a valid value keeps its text, a hostile one is a placeholder', async (_name, valid, validReason, hostile, hostileReason) => {
    expect(await reasonsFor(valid)).toEqual([validReason]);
    for (const value of HOSTILE) {
      const reasons = await reasonsFor(hostile(value));
      expect(reasons).toEqual([hostileReason]);
    }
  });

  it('a non-string EIP-712 domain or transfer method is a placeholder, not JSON', async () => {
    expect(await reasonsFor({ extra: { name: { EVIL: [1] }, version: ['2'] } })).toEqual([
      'EIP-712 domain ? version ? is not the expected "USDC" version "2"',
    ]);
    expect(await reasonsFor({ extra: { name: 'USDC', version: '2', assetTransferMethod: { EVIL: 1 } } })).toEqual([
      `transfer method ? is not 'eip3009'`,
    ]);
  });
});
