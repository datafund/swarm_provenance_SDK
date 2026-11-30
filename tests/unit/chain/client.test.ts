import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { ChainClient } from '../../../src/chain/client.js';
import {
  ChainConfigurationError,
  ChainConnectionError,
  ChainTransactionError,
  ChainValidationError,
  DataAlreadyRegisteredError,
  DataNotRegisteredError,
  ReceiptTimeoutError,
  SignerRequiredError,
} from '../../../src/chain/errors.js';
import { DataStatus } from '../../../src/chain/types.js';
import type { Address, Hex, ChainSigner } from '../../../src/chain/types.js';
import { encodeAbiParameters, encodeEventTopics, getAddress, toFunctionSelector, type AbiEvent } from 'viem';
import { DATA_PROVENANCE_ABI } from '../../../src/chain/abi.js';
import { BASE_SEPOLIA } from '../../../src/chain/constants.js';

// Mock viem's createPublicClient: reads, receipts, and the chain/code checks done before writes
const mockReadContract = vi.fn();
const mockWaitForTransactionReceipt = vi.fn();
const mockGetChainId = vi.fn();
const mockGetBytecode = vi.fn();

vi.mock('viem', async () => {
  const actual = await vi.importActual('viem');
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: mockReadContract,
      waitForTransactionReceipt: mockWaitForTransactionReceipt,
      getChainId: mockGetChainId,
      getBytecode: mockGetBytecode,
    }),
  };
});

/** Logs as the deployed contract emits them, so writes count as done (#116) */
function eventLogs(eventName: string, count = 1, address: string = BASE_SEPOLIA.contractAddress) {
  const event = DATA_PROVENANCE_ABI.find((item) => item.type === 'event' && item.name === eventName) as AbiEvent;
  const args: Record<string, unknown> = Object.fromEntries(
    event.inputs.map((input): [string, unknown] => [input.name ?? '', SAMPLE_VALUES[input.type] ?? SAMPLE_VALUES['bytes32']]),
  );
  const topics = encodeEventTopics({ abi: [event], eventName, args } as never) as Hex[];
  const unindexed = event.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(unindexed, unindexed.map((i): unknown => args[i.name ?? '']));
  return Array.from({ length: count }, () => ({ address, topics, data }));
}

const SAMPLE_VALUES: Record<string, unknown> = {
  bytes32: `0x${'ab'.repeat(32)}`,
  'bytes32[]': [`0x${'ab'.repeat(32)}`],
  address: '0x1234567890abcdef1234567890abcdef12345678',
  string: 'x',
  bool: true,
  uint8: 0,
  uint256: 0n,
};

const MOCK_ADDRESS: Address = '0x1234567890abcdef1234567890abcdef12345678';
const MOCK_TX_HASH: Hex = `0x${'bb'.repeat(32)}`;
/** anchorFor's owner: not the mock signer, which cannot be its own delegate (#123) */
const DATA_OWNER: Address = '0x5555555555555555555555555555555555555555';
const SAMPLE_HASH = 'ab'.repeat(32);
const SAMPLE_HASH_0X: Hex = `0x${SAMPLE_HASH}`;
const ZERO_HASH: Hex = `0x${'00'.repeat(32)}`;

function createMockSigner(): ChainSigner {
  return {
    getAddress: () => Promise.resolve(MOCK_ADDRESS),
    getChainId: () => Promise.resolve(84532),
    sendTransaction: () => Promise.resolve(MOCK_TX_HASH),
  };
}

describe('ChainClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued once-values: drop them so a failing test cannot leak into the next
    mockReadContract.mockReset();
    mockWaitForTransactionReceipt.mockReset();
    // Default: RPC on Base Sepolia, contract deployed
    mockGetChainId.mockResolvedValue(84532);
    mockGetBytecode.mockResolvedValue('0x6080');
  });

  describe('constructor', () => {
    it('should create with preset string', () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      expect(client).toBeInstanceOf(ChainClient);
    });

    it('should create with custom preset object', () => {
      const client = new ChainClient({
        chain: {
          chainId: 1,
          name: 'custom',
          rpcUrl: 'https://example.com',
          contractAddress: '0x1234567890abcdef1234567890abcdef12345678',
          explorerUrl: 'https://explorer.example.com',
        },
      });
      expect(client).toBeInstanceOf(ChainClient);
    });

    it('should throw for unknown preset', () => {
      expect(() => new ChainClient({ chain: 'unknown-chain' })).toThrow(ChainConfigurationError);
    });

    it('should throw for zero contract address (mainnet not deployed)', () => {
      expect(() => new ChainClient({ chain: 'base' })).toThrow(ChainConfigurationError);
    });
  });

  describe('verifyOnChain', () => {
    it('should return true when record exists', async () => {
      mockReadContract.mockResolvedValueOnce([
        SAMPLE_HASH_0X,              // dataHash
        MOCK_ADDRESS,                // owner
        BigInt(1700000000),          // timestamp
        'dataset',                   // dataType
        0,                           // status
      ]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const result = await client.verifyOnChain(SAMPLE_HASH);
      expect(result).toBe(true);
    });

    it('should return false when record does not exist', async () => {
      mockReadContract.mockResolvedValueOnce([
        ZERO_HASH,                    // zero = not registered
        '0x' + '00'.repeat(20),
        BigInt(0),
        '',
        0,
      ]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const result = await client.verifyOnChain(SAMPLE_HASH);
      expect(result).toBe(false);
    });

    it('should accept both 0x-prefixed and bare hash', async () => {
      mockReadContract.mockResolvedValue([SAMPLE_HASH_0X, MOCK_ADDRESS, BigInt(0), '', 0]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      await client.verifyOnChain(SAMPLE_HASH);
      await client.verifyOnChain(SAMPLE_HASH_0X);
      expect(mockReadContract).toHaveBeenCalledTimes(2);
    });
  });

  describe('getDataRecord', () => {
    it('should return parsed record', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: SAMPLE_HASH_0X,
        owner: MOCK_ADDRESS,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        transformationLinks: [{ newDataHash: `0x${'cd'.repeat(32)}`, description: 'transformed-v2' }],
        accessors: [MOCK_ADDRESS],
        status: 0,
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const record = await client.getDataRecord(SAMPLE_HASH);

      expect(record.dataHash).toBe(SAMPLE_HASH_0X);
      expect(record.owner).toBe(MOCK_ADDRESS);
      expect(record.timestamp).toBe(1700000000);
      expect(record.dataType).toBe('dataset');
      expect(record.status).toBe(DataStatus.ACTIVE);
      expect(record.accessors).toEqual([MOCK_ADDRESS]);
      expect(record.transformationLinks).toEqual([{ newDataHash: `0x${'cd'.repeat(32)}`, description: 'transformed-v2' }]);
    });

    it('should not set parents (only getProvenanceChain knows them)', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: SAMPLE_HASH_0X,
        owner: MOCK_ADDRESS,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const record = await client.getDataRecord(SAMPLE_HASH);

      expect('parents' in record).toBe(false);
    });

    it('should throw DataNotRegisteredError for zero hash', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getDataRecord(SAMPLE_HASH)).rejects.toThrow('not registered');
    });
  });

  describe('anchor', () => {
    it('should throw SignerRequiredError without signer', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.anchor(SAMPLE_HASH, 'dataset')).rejects.toThrow(SignerRequiredError);
    });

    it('should anchor data and return result', async () => {
      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(12345),
        gasUsed: BigInt(50000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.anchor(SAMPLE_HASH, 'dataset');

      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(result.blockNumber).toBe(12345);
      expect(result.gasUsed).toBe(BigInt(50000));
      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
      expect(result.dataType).toBe('dataset');
      expect(result.owner).toBe(MOCK_ADDRESS);
      expect(result.explorerUrl).toContain(MOCK_TX_HASH);
    });

    it('should throw on reverted transaction', async () => {
      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'reverted',
        blockNumber: BigInt(12345),
        gasUsed: BigInt(21000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.anchor(SAMPLE_HASH, 'dataset')).rejects.toThrow('reverted');
    });

    it('should throw DataAlreadyRegisteredError when hash is already registered', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: SAMPLE_HASH_0X,
        owner: MOCK_ADDRESS,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.anchor(SAMPLE_HASH, 'dataset')).rejects.toThrow(DataAlreadyRegisteredError);
    });

    describe('ownedBySigner on DataAlreadyRegisteredError (#123)', () => {
      const registeredBy = (owner: string) => ({
        dataHash: SAMPLE_HASH_0X,
        owner,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });
      const notRegistered = {
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      };

      it('is true when the signer owns the record (address case ignored)', async () => {
        mockReadContract.mockResolvedValueOnce(registeredBy(MOCK_ADDRESS.toUpperCase().replace('0X', '0x')));
        const client = new ChainClient({ chain: 'base-sepolia', signer: createMockSigner() });
        const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DataAlreadyRegisteredError);
        expect((error as DataAlreadyRegisteredError).ownedBySigner).toBe(true);
      });

      it('is false when another address owns the record', async () => {
        mockReadContract.mockResolvedValueOnce(registeredBy('0x' + '99'.repeat(20)));
        const client = new ChainClient({ chain: 'base-sepolia', signer: createMockSigner() });
        const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
        expect((error as DataAlreadyRegisteredError).ownedBySigner).toBe(false);
        expect((error as DataAlreadyRegisteredError).owner).toBe('0x' + '99'.repeat(20));
      });

      it('is set by anchorFor too (compared with the signer, not the owner passed)', async () => {
        mockReadContract.mockResolvedValueOnce(registeredBy('0x' + '99'.repeat(20)));
        const client = new ChainClient({ chain: 'base-sepolia', signer: createMockSigner() });
        const error = await client.anchorFor(SAMPLE_HASH, 'dataset', '0x' + '99'.repeat(20)).catch((e: unknown) => e);
        expect((error as DataAlreadyRegisteredError).ownedBySigner).toBe(false);
      });

      it('is set after an already-registered revert when the record can be read', async () => {
        mockReadContract.mockResolvedValueOnce(notRegistered).mockResolvedValueOnce(registeredBy(MOCK_ADDRESS));
        const signer: ChainSigner = {
          ...createMockSigner(),
          sendTransaction: () => Promise.reject(new Error('execution reverted: Data already registered')),
        };
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DataAlreadyRegisteredError);
        expect((error as DataAlreadyRegisteredError).ownedBySigner).toBe(true);
      });

      it('is undefined when the owner could not be read', async () => {
        mockReadContract.mockResolvedValueOnce(notRegistered).mockRejectedValueOnce(new Error('rpc down'));
        const signer: ChainSigner = {
          ...createMockSigner(),
          sendTransaction: () => Promise.reject(new Error('execution reverted: Data already registered')),
        };
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DataAlreadyRegisteredError);
        expect((error as DataAlreadyRegisteredError).owner).toBe('');
        expect((error as DataAlreadyRegisteredError).ownedBySigner).toBeUndefined();
      });
    });

    it('should proceed when hash is not registered', async () => {
      // Pre-check: hash not registered (getDataRecord returns zero)
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(12345),
        gasUsed: BigInt(50000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.anchor(SAMPLE_HASH, 'dataset');

      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
    });
  });

  describe('recordAccess', () => {
    it('should throw SignerRequiredError without signer', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.recordAccess(SAMPLE_HASH)).rejects.toThrow(SignerRequiredError);
    });

    it('should record access and return result', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataAccessed'),
        blockNumber: BigInt(12346),
        gasUsed: BigInt(30000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.recordAccess(SAMPLE_HASH);

      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
      expect(result.accessor).toBe(MOCK_ADDRESS);
    });
  });

  // ─── Phase 2 Read Operations ────────────────────────────────

  describe('getUserDataRecords', () => {
    it('should return list of hashes', async () => {
      mockReadContract.mockResolvedValueOnce([SAMPLE_HASH_0X]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const result = await client.getUserDataRecords(MOCK_ADDRESS);
      expect(result).toEqual([SAMPLE_HASH_0X]);
    });

    it('should throw on invalid address', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getUserDataRecords('bad')).rejects.toThrow('Invalid Ethereum address');
    });
  });

  describe('hasAddressAccessed', () => {
    it('should return true when accessed', async () => {
      mockReadContract.mockResolvedValueOnce(true);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const result = await client.hasAddressAccessed(SAMPLE_HASH, MOCK_ADDRESS);
      expect(result).toBe(true);
    });

    it('should return false when not accessed', async () => {
      mockReadContract.mockResolvedValueOnce(false);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const result = await client.hasAddressAccessed(SAMPLE_HASH, MOCK_ADDRESS);
      expect(result).toBe(false);
    });
  });

  describe('isAuthorizedDelegate', () => {
    it('should return boolean', async () => {
      mockReadContract.mockResolvedValueOnce(true);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const result = await client.isAuthorizedDelegate(MOCK_ADDRESS, MOCK_ADDRESS);
      expect(result).toBe(true);
    });
  });

  // ─── Phase 2 Write Operations ────────────────────────────────

  describe('anchorFor', () => {
    it('should throw SignerRequiredError without signer', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.anchorFor(SAMPLE_HASH, 'dataset', MOCK_ADDRESS)).rejects.toThrow(SignerRequiredError);
    });

    it('should throw DataAlreadyRegisteredError when hash is already registered', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: SAMPLE_HASH_0X,
        owner: MOCK_ADDRESS,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.anchorFor(SAMPLE_HASH, 'dataset', DATA_OWNER)).rejects.toThrow(DataAlreadyRegisteredError);
    });

    it('should anchor for another owner', async () => {
      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(100),
        gasUsed: BigInt(60000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.anchorFor(SAMPLE_HASH, 'dataset', DATA_OWNER);

      expect(result.owner).toBe(DATA_OWNER);
      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
    });
  });

  describe('recordTransformation', () => {
    it('should record transformation', async () => {
      // 1st call: getTransformationLinks check (no duplicates)
      mockReadContract.mockResolvedValueOnce([]);
      // 2nd call: verifyOnChain (new hash not registered) — dataRecords returns zero
      mockReadContract.mockResolvedValueOnce([ZERO_HASH, '0x' + '00'.repeat(20), BigInt(0), '', ZERO_HASH, 0]);
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataTransformed'),
        blockNumber: BigInt(101),
        gasUsed: BigInt(55000),
      });

      const newHash = 'cd'.repeat(32);
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.recordTransformation(SAMPLE_HASH, newHash, 'filtered PII');

      expect(result.originalHash).toBe(SAMPLE_HASH_0X);
      expect(result.newHash).toBe(`0x${newHash}`);
      expect(result.description).toBe('filtered PII');
    });

    it('should throw on duplicate transformation', async () => {
      const newHash = 'cd'.repeat(32);
      // getTransformationLinks returns an existing link; verifyOnChain (run in parallel) says not registered
      mockReadContract.mockImplementation(({ functionName }: { functionName: string }) =>
        Promise.resolve(
          functionName === 'getTransformationLinks'
            ? [{ newDataHash: `0x${newHash}`, description: 'already done' }]
            : [ZERO_HASH, '0x' + '00'.repeat(20), 0n, '', ZERO_HASH, 0],
        ),
      );

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });

      await expect(
        client.recordTransformation(SAMPLE_HASH, newHash, 'filtered PII')
      ).rejects.toThrow('already recorded on-chain');
    });

    it('should throw when new hash is already registered', async () => {
      const newHash = 'cd'.repeat(32);
      // 1st call: getTransformationLinks (no duplicates)
      mockReadContract.mockResolvedValueOnce([]);
      // 2nd call: verifyOnChain — new hash IS registered
      mockReadContract.mockResolvedValueOnce([`0x${newHash}`, MOCK_ADDRESS, BigInt(1700000000), 'dataset', ZERO_HASH, 0]);

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });

      await expect(
        client.recordTransformation(SAMPLE_HASH, newHash, 'filtered PII')
      ).rejects.toThrow('already registered on-chain');
    });

    it('surfaces a failed pre-check instead of sending blind (#116)', async () => {
      mockReadContract.mockRejectedValueOnce(new Error('RPC timeout'));
      const signer = createMockSigner();
      const send = vi.spyOn(signer, 'sendTransaction');
      const client = new ChainClient({ chain: 'base-sepolia', signer });

      await expect(client.recordTransformation(SAMPLE_HASH, 'cd'.repeat(32), 'filtered PII')).rejects.toThrow(ChainConnectionError);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('setDataStatus', () => {
    it('should set status', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataStatusChanged'),
        blockNumber: BigInt(102),
        gasUsed: BigInt(40000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.setDataStatus(SAMPLE_HASH, DataStatus.RESTRICTED);

      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
      expect(result.newStatus).toBe(DataStatus.RESTRICTED);
    });
  });

  describe('transferOwnership', () => {
    it('should transfer ownership', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataOwnershipTransferred'),
        blockNumber: BigInt(103),
        gasUsed: BigInt(45000),
      });

      const newOwner: Address = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.transferOwnership(SAMPLE_HASH, newOwner);

      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
      expect(result.newOwner).toBe(newOwner);
    });

    it('should throw on invalid address', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.transferOwnership(SAMPLE_HASH, 'bad')).rejects.toThrow('Invalid Ethereum address');
    });
  });

  describe('setDelegate', () => {
    it('should set delegate', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DelegateAuthorized'),
        blockNumber: BigInt(104),
        gasUsed: BigInt(35000),
      });

      // Not the signer's own address: the contract reverts that ("Cannot delegate to self", #123)
      const DELEGATE: Address = '0x9999999999999999999999999999999999999999';
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.setDelegate(DELEGATE, true);

      expect(result.delegate).toBe(DELEGATE);
      expect(result.authorized).toBe(true);
    });
  });

  describe('batchAnchor', () => {
    it('should batch anchor multiple hashes', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered', 2),
        blockNumber: BigInt(105),
        gasUsed: BigInt(120000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.batchAnchor([
        { dataHash: SAMPLE_HASH, dataType: 'dataset' },
        { dataHash: 'cd'.repeat(32), dataType: 'model' },
      ]);

      expect(result.count).toBe(2);
      expect(result.txHash).toBe(MOCK_TX_HASH);
    });
  });

  describe('batchRecordAccess', () => {
    it('should batch record access', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataAccessed', 2),
        blockNumber: BigInt(106),
        gasUsed: BigInt(80000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.batchRecordAccess([SAMPLE_HASH, 'cd'.repeat(32)]);

      expect(result.count).toBe(2);
    });
  });

  describe('batchSetDataStatus', () => {
    it('should batch set status', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataStatusChanged', 2),
        blockNumber: BigInt(107),
        gasUsed: BigInt(90000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.batchSetDataStatus([
        { dataHash: SAMPLE_HASH, status: DataStatus.RESTRICTED },
        { dataHash: 'cd'.repeat(32), status: DataStatus.DELETED },
      ]);

      expect(result.count).toBe(2);
    });
  });

  describe('gasLimit config', () => {
    it('should pass gas limit to signer when configured', async () => {
      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(200),
        gasUsed: BigInt(50000),
      });

      const sendTransaction = vi.fn().mockResolvedValue(MOCK_TX_HASH);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer, gasLimit: 500_000 });
      await client.anchor(SAMPLE_HASH, 'dataset');

      expect(sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ gas: BigInt(500_000) }),
      );
    });

    it('should not pass gas when gasLimit is not configured', async () => {
      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(201),
        gasUsed: BigInt(50000),
      });

      const sendTransaction = vi.fn().mockResolvedValue(MOCK_TX_HASH);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await client.anchor(SAMPLE_HASH, 'dataset');

      expect(sendTransaction).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(sendTransaction.mock.calls[0][0]).not.toHaveProperty('gas');
    });
  });

  describe('batch size validation', () => {
    it('should throw on empty batch', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.batchAnchor([])).rejects.toThrow(ChainValidationError);
      await expect(client.batchAnchor([])).rejects.toThrow('at least one item');
    });

    it('should throw when batch exceeds maximum size', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const items = Array.from({ length: 51 }, (_, i) => ({
        dataHash: `${i.toString(16).padStart(2, '0')}`.repeat(32),
        dataType: 'dataset',
      }));

      await expect(client.batchAnchor(items)).rejects.toThrow(ChainValidationError);
      await expect(client.batchAnchor(items)).rejects.toThrow('exceeds maximum of 50');
    });

    it('should throw on empty batchRecordAccess', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.batchRecordAccess([])).rejects.toThrow(ChainValidationError);
    });

    it('should throw on empty batchSetDataStatus', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.batchSetDataStatus([])).rejects.toThrow(ChainValidationError);
    });
  });

  describe('input validation gaps (#123)', () => {
    // Each case is refused locally: no RPC read, no chain check, nothing sent.
    // Contract rules marked "deployed" were confirmed by eth_call against the
    // Base Sepolia contract (revert reason in the comment).
    const H1: Hex = `0x${'11'.repeat(32)}`;
    const H2: Hex = `0x${'22'.repeat(32)}`;
    const H3: Hex = `0x${'33'.repeat(32)}`;
    const OTHER: Address = '0x9999999999999999999999999999999999999999';
    const ZERO_ADDR = '0x' + '00'.repeat(20);
    let sendTransaction: ReturnType<typeof vi.fn<[unknown], Promise<Hex>>>;
    let client: ChainClient;

    beforeEach(() => {
      sendTransaction = vi.fn<[unknown], Promise<Hex>>().mockResolvedValue(MOCK_TX_HASH);
      client = new ChainClient({
        chain: 'base-sepolia',
        signer: { ...createMockSigner(), sendTransaction },
      });
    });

    const refusedLocally = async (call: () => Promise<unknown>, pattern: RegExp) => {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ChainValidationError);
      expect((error as Error).message).toMatch(pattern);
      expect(mockReadContract).not.toHaveBeenCalled();
      expect(mockGetChainId).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
    };

    // deployed: "Invalid data hash"
    it('anchor, anchorFor and batchAnchor refuse the zero hash', async () => {
      await refusedLocally(() => client.anchor(ZERO_HASH, 'dataset'), /zero hash/);
      await refusedLocally(() => client.anchorFor(ZERO_HASH, 'dataset', OTHER), /zero hash/);
      await refusedLocally(() => client.batchAnchor([{ dataHash: H1, dataType: 'a' }, { dataHash: ZERO_HASH, dataType: 'b' }]), /zero hash/);
    });

    // deployed: "Data type too long"
    it('refuses a data type over 64 UTF-8 bytes (anchor, batchAnchor, mergeTransform)', async () => {
      await refusedLocally(() => client.anchor(H1, 'a'.repeat(65)), /64 bytes/);
      await refusedLocally(() => client.anchor(H1, '€'.repeat(22)), /64 bytes/); // 66 bytes, 22 characters
      await refusedLocally(() => client.batchAnchor([{ dataHash: H1, dataType: 'a'.repeat(65) }]), /64 bytes/);
      await refusedLocally(() => client.mergeTransform([H1, H2], H3, 'merge', 'a'.repeat(65)), /64 bytes/);
    });

    // deployed: "Data type cannot be empty"
    it('mergeTransform refuses an empty newDataType', async () => {
      await refusedLocally(() => client.mergeTransform([H1, H2], H3, 'merge', ''), /Data type/);
    });

    // Stricter than the contract (which accepts any non-empty bytes), as for anchor()
    // and batchAnchor(): kept for consistency across methods (#123)
    it('mergeTransform refuses a whitespace-only newDataType', async () => {
      await refusedLocally(() => client.mergeTransform([H1, H2], H3, 'merge', '   '), /Data type must not be empty/);
    });

    // deployed: "Transformation cannot be empty" / "Transformation too long"
    it('refuses an empty description or one over 256 UTF-8 bytes', async () => {
      await refusedLocally(() => client.recordTransformation(H1, H2, ''), /description/i);
      await refusedLocally(() => client.recordTransformation(H1, H2, 'd'.repeat(257)), /256 bytes/);
      await refusedLocally(() => client.mergeTransform([H1, H2], H3, ''), /description/i);
      await refusedLocally(() => client.mergeTransform([H1, H2], H3, 'd'.repeat(257)), /256 bytes/);
    });

    // deployed: "Storage ref cannot equal data hash"
    it('refuses a storageRef equal to the data hash', async () => {
      await refusedLocally(() => client.anchor(H1, 'dataset', H1.toUpperCase().replace('0X', '0x')), /storageRef/);
      await refusedLocally(() => client.anchorFor(H1, 'dataset', OTHER, H1), /storageRef/);
      await refusedLocally(() => client.batchAnchor([{ dataHash: H1, dataType: 'a', storageRef: H1 }]), /storageRef/);
    });

    it('explains that an encrypted (128-hex) Swarm reference does not fit the contract', async () => {
      await refusedLocally(() => client.anchor(H1, 'dataset', 'ab'.repeat(64)), /encrypted.*bytes32/);
    });

    // deployed: "Data already registered" / "Storage ref already mapped" on the second item
    it('batchAnchor refuses duplicate data hashes or storageRefs within the batch', async () => {
      await refusedLocally(
        () => client.batchAnchor([{ dataHash: H1, dataType: 'a' }, { dataHash: H1.toUpperCase().replace('0X', '0x'), dataType: 'b' }]),
        /[Dd]uplicate/,
      );
      await refusedLocally(
        () => client.batchAnchor([{ dataHash: H1, dataType: 'a', storageRef: H3 }, { dataHash: H2, dataType: 'b', storageRef: H3 }]),
        /[Dd]uplicate/,
      );
    });

    // deployed: "Invalid source hash", "Duplicate source hash", "New data hash already exists"
    it('mergeTransform refuses a zero source, duplicate sources, and a new hash among the sources', async () => {
      await refusedLocally(() => client.mergeTransform([H1, ZERO_HASH], H3, 'merge'), /zero hash/);
      await refusedLocally(() => client.mergeTransform([H1, H2, H1], H3, 'merge'), /[Dd]uplicate/);
      await refusedLocally(() => client.mergeTransform([H1, H2], H2, 'merge'), /source/);
    });

    // deployed: "New data hash already exists"
    it('recordTransformation refuses the same original and new hash', async () => {
      await refusedLocally(() => client.recordTransformation(H1, H1, 'step'), /differ/);
    });

    it('setDataStatus and batchSetDataStatus accept only DataStatus values 0, 1 and 2', async () => {
      await refusedLocally(() => client.setDataStatus(H1, 3 as DataStatus), /status/);
      await refusedLocally(() => client.setDataStatus(H1, 1.5 as DataStatus), /status/);
      await refusedLocally(() => client.setDataStatus(H1, -1 as DataStatus), /status/);
      await refusedLocally(() => client.batchSetDataStatus([{ dataHash: H1, status: DataStatus.ACTIVE }, { dataHash: H2, status: 7 as DataStatus }]), /status/);
    });

    it('refuses the zero address as owner, new owner or delegate', async () => {
      await refusedLocally(() => client.anchorFor(H1, 'dataset', ZERO_ADDR), /zero address/);
      await refusedLocally(() => client.transferOwnership(H1, ZERO_ADDR), /zero address/);
      await refusedLocally(() => client.setDelegate(ZERO_ADDR, true), /zero address/);
    });

    // deployed: "Already the owner" / "Cannot delegate to self" (checked against the signer
    // after the chain check, so the chain check runs but nothing is sent)
    it('transferOwnership refuses the signer\'s own address as the new owner', async () => {
      // The checksummed spelling: compared case-insensitively with the signer's lowercase address
      const error = await client.transferOwnership(H1, getAddress(MOCK_ADDRESS)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ChainValidationError);
      expect((error as Error).message).toMatch(/already the owner|signer/i);
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('setDelegate refuses the signer\'s own address as delegate', async () => {
      for (const authorized of [true, false]) {
        const error = await client.setDelegate(getAddress(MOCK_ADDRESS), authorized).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ChainValidationError);
        expect((error as Error).message).toMatch(/yourself|own address|self/i);
      }
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    // A mixed-case address must carry a valid EIP-55 checksum, or viem's encoder throws a raw
    // InvalidAddressError; all-uppercase is passed to viem in lowercase
    const BAD_MIXED = '0x1234567890ABCDEF1234567890abcdef12345678';

    it('refuses a mixed-case address with a wrong checksum before any network call', async () => {
      await refusedLocally(() => client.getUserDataRecords(BAD_MIXED), /checksum/);
      await refusedLocally(() => client.isAuthorizedDelegate(BAD_MIXED, OTHER), /checksum/);
      await refusedLocally(() => client.transferOwnership(H1, BAD_MIXED), /checksum/);
      await refusedLocally(() => client.setDelegate(BAD_MIXED, true), /checksum/);
      await refusedLocally(() => client.anchorFor(H1, 'dataset', BAD_MIXED), /checksum/);
    });

    it('accepts an all-uppercase address and passes it to viem in lowercase', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataOwnershipTransferred'),
        blockNumber: BigInt(1),
        gasUsed: BigInt(1),
      });
      const upper = '0xABCDEF1234567890ABCDEF1234567890ABCDEF12';
      // The calldata is encoded by the real viem, which rejects all-uppercase hex
      await expect(client.transferOwnership(H1, upper)).resolves.toMatchObject({ newOwner: upper.toLowerCase() });
      expect(sendTransaction).toHaveBeenCalledTimes(1);

      mockReadContract.mockResolvedValueOnce([]);
      await client.getUserDataRecords(upper);
      expect((mockReadContract.mock.calls.at(-1) as [{ args: unknown[] }])[0].args).toEqual([upper.toLowerCase()]);
    });

    // deployed: registerDataFor "Not authorized delegate" (self-delegation is impossible)
    it('anchorFor refuses the signer as actualOwner and points to anchor()', async () => {
      const error = await client.anchorFor(H1, 'dataset', getAddress(MOCK_ADDRESS)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ChainValidationError);
      expect((error as Error).message).toContain('anchor()');
      expect(mockReadContract).not.toHaveBeenCalled(); // before the already-registered pre-check
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    // deployed: "Status unchanged" when a hash repeats with the status of its previous entry
    it('batchSetDataStatus refuses a hash repeated with the same status as its previous entry', async () => {
      await refusedLocally(
        () => client.batchSetDataStatus([{ dataHash: H1, status: DataStatus.RESTRICTED }, { dataHash: H1, status: DataStatus.RESTRICTED }]),
        /status/i,
      );
      await refusedLocally(
        () =>
          client.batchSetDataStatus([
            { dataHash: H1, status: DataStatus.RESTRICTED },
            { dataHash: H2, status: DataStatus.RESTRICTED },
            { dataHash: H1.toUpperCase().replace('0X', '0x'), status: DataStatus.DELETED },
            { dataHash: H1, status: DataStatus.DELETED },
          ]),
        /status/i,
      );
    });

    it('batchSetDataStatus still allows a hash repeated with a different status', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataStatusChanged', 3),
        blockNumber: BigInt(1),
        gasUsed: BigInt(1),
      });
      await expect(
        client.batchSetDataStatus([
          { dataHash: H1, status: DataStatus.RESTRICTED },
          { dataHash: H1, status: DataStatus.DELETED },
          { dataHash: H1, status: DataStatus.RESTRICTED },
        ]),
      ).resolves.toMatchObject({ count: 3 });
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('results echo the address that was sent (normalized), not the raw input', async () => {
      const upper = '0xABCDEF1234567890ABCDEF1234567890ABCDEF12';
      const lower = upper.toLowerCase();
      mockWaitForTransactionReceipt
        .mockResolvedValueOnce({ status: 'success', logs: eventLogs('DelegateAuthorized'), blockNumber: BigInt(1), gasUsed: BigInt(1) })
        .mockResolvedValueOnce({ status: 'success', logs: eventLogs('DataRegistered'), blockNumber: BigInt(1), gasUsed: BigInt(1) });
      await expect(client.setDelegate(upper, true)).resolves.toMatchObject({ delegate: lower });
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });
      await expect(client.anchorFor(H1, 'dataset', upper)).resolves.toMatchObject({ owner: lower });
    });

    it('getUserDataRecordsPaginated accepts only non-negative safe integers', async () => {
      await refusedLocally(() => client.getUserDataRecordsPaginated(MOCK_ADDRESS, -1, 10), /offset/);
      await refusedLocally(() => client.getUserDataRecordsPaginated(MOCK_ADDRESS, 0, 1.5), /limit/);
      await refusedLocally(() => client.getUserDataRecordsPaginated(MOCK_ADDRESS, Number.NaN, 10), /offset/);
      await refusedLocally(() => client.getUserDataRecordsPaginated(MOCK_ADDRESS, 0, 2 ** 60), /limit/);
    });

    it('the constructor refuses a malformed contract address or gas limit', () => {
      expect(() => new ChainClient({ chain: 'base-sepolia', contractAddress: '0x1234' as Address })).toThrow(ChainConfigurationError);
      expect(() => new ChainClient({ chain: { ...BASE_SEPOLIA, contractAddress: 'not-an-address' as Address } })).toThrow(ChainConfigurationError);
      expect(() => new ChainClient({ chain: 'base-sepolia', contractAddress: '0x1234567890ABCDEF1234567890abcdef12345678' })).toThrow(/checksum/);
      expect(() => new ChainClient({ chain: 'base-sepolia', gasLimit: 0 })).toThrow(ChainConfigurationError);
      expect(() => new ChainClient({ chain: 'base-sepolia', gasLimit: 1.5 })).toThrow(ChainConfigurationError);
      expect(() => new ChainClient({ chain: 'base-sepolia', gasLimit: -1n })).toThrow(ChainConfigurationError);
      expect(new ChainClient({ chain: 'base-sepolia', gasLimit: 500_000n })).toBeInstanceOf(ChainClient);
    });
  });

  describe('getExplorerUrl', () => {
    it('should return correct explorer URL', () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      const url = client.getExplorerUrl('0xabc');
      expect(url).toBe('https://sepolia.basescan.org/tx/0xabc');
    });
  });

  // ─── v2 Read Operations ──────────────────────────────────────

  describe('getTransformationLinks', () => {
    it('should return transformation links', async () => {
      const childHash: Hex = `0x${'cd'.repeat(32)}`;
      mockReadContract.mockResolvedValueOnce([
        { newDataHash: childHash, description: 'filtered PII' },
      ]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const links = await client.getTransformationLinks(SAMPLE_HASH);

      expect(links).toEqual([{ newDataHash: childHash, description: 'filtered PII' }]);
    });

    it('should return empty array when no links', async () => {
      mockReadContract.mockResolvedValueOnce([]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const links = await client.getTransformationLinks(SAMPLE_HASH);

      expect(links).toEqual([]);
    });
  });

  describe('getTransformationParents', () => {
    it('should return parent hashes', async () => {
      const parentHash: Hex = `0x${'ee'.repeat(32)}`;
      mockReadContract.mockResolvedValueOnce([parentHash]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const parents = await client.getTransformationParents(SAMPLE_HASH);

      expect(parents).toEqual([parentHash]);
    });

    it('should return empty array when no parents', async () => {
      mockReadContract.mockResolvedValueOnce([]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const parents = await client.getTransformationParents(SAMPLE_HASH);

      expect(parents).toEqual([]);
    });
  });

  describe('getChildHashes', () => {
    it('should return child hashes', async () => {
      const childHash: Hex = `0x${'dd'.repeat(32)}`;
      mockReadContract.mockResolvedValueOnce([childHash]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const children = await client.getChildHashes(SAMPLE_HASH);

      expect(children).toEqual([childHash]);
    });
  });

  describe('getProvenanceChain', () => {
    const hashA = SAMPLE_HASH_0X;
    const hashB: Hex = `0x${'bb'.repeat(32)}`;
    const hashC: Hex = `0x${'cc'.repeat(32)}`;

    // clearAllMocks keeps implementations and queued once-values: reset on both
    // sides so nothing leaks into or out of this suite
    beforeEach(() => {
      mockReadContract.mockReset();
    });
    afterEach(() => {
      mockReadContract.mockReset();
    });

    /** On-chain fixture: hash -> children (transformationLinks) and parents. Unlisted hashes are unregistered. */
    function mockDag(nodes: Record<string, { children: Hex[]; parents: Hex[] | Error; record?: Error }>): void {
      mockReadContract.mockImplementation(({ functionName, args }: { functionName: string; args: [Hex] }) => {
        const node = nodes[args[0]];
        if (functionName === 'getDataRecord') {
          if (node?.record) return Promise.reject(node.record);
          return Promise.resolve({
            dataHash: node ? args[0] : ZERO_HASH,
            owner: MOCK_ADDRESS,
            timestamp: BigInt(1000),
            dataType: 'dataset',
            transformationLinks: (node?.children ?? []).map((c) => ({ newDataHash: c, description: 'step' })),
            accessors: [],
            status: 0,
          });
        }
        if (functionName === 'getTransformationParents') {
          const parents = node?.parents ?? [];
          return parents instanceof Error ? Promise.reject(parents) : Promise.resolve(parents);
        }
        return Promise.reject(new Error(`unexpected call: ${functionName}`));
      });
    }

    const calledFunctions = () =>
      (mockReadContract.mock.calls as Array<[{ functionName: string }]>).map(([req]) => req.functionName);

    it('should traverse the provenance DAG and keep both edge directions', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [hashC], parents: [hashA] },
        [hashC]: { children: [], parents: [hashB] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const chain = await client.getProvenanceChain(SAMPLE_HASH);

      expect(chain.map((r) => r.dataHash)).toEqual([hashA, hashB, hashC]);
      // Parent edges fetched during traversal are kept, so the DAG can be rebuilt (#100)
      expect(chain.map((r) => r.parents)).toEqual([[], [hashA], [hashB]]);
    });

    describe('getProvenanceChainResult: result-level completeness (#123)', () => {
      it('is complete when no node reached maxDepth', async () => {
        mockDag({
          [hashA]: { children: [hashB], parents: [] },
          [hashB]: { children: [hashC], parents: [hashA] },
          [hashC]: { children: [], parents: [hashB] },
        });
        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getProvenanceChainResult(SAMPLE_HASH);
        expect(result.records.map((r) => r.dataHash)).toEqual([hashA, hashB, hashC]);
        expect(result.complete).toBe(true);
        expect(result.truncated).toEqual([]);
      });

      it('is incomplete and names the unexpanded nodes when maxDepth cuts the traversal', async () => {
        mockDag({
          [hashA]: { children: [hashB], parents: [] },
          [hashB]: { children: [hashC], parents: [hashA] },
          [hashC]: { children: [], parents: [hashB] },
        });
        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getProvenanceChainResult(SAMPLE_HASH, 1);
        expect(result.records.map((r) => r.dataHash)).toEqual([hashA, hashB]);
        expect(result.complete).toBe(false);
        expect(result.truncated).toEqual([hashB]);
        expect(result.records[1]!.parents).toBeUndefined();
      });

      it('is complete when the lineage is exactly maxDepth deep: a frontier leaf cuts nothing off', async () => {
        mockDag({
          [hashA]: { children: [hashB], parents: [] },
          [hashB]: { children: [], parents: [hashA] },
        });
        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getProvenanceChainResult(SAMPLE_HASH, 1);
        expect(result.records.map((r) => r.dataHash)).toEqual([hashA, hashB]);
        expect(result.complete).toBe(true);
        expect(result.truncated).toEqual([]);
      });

      it('is incomplete when a frontier node has an unvisited parent (cut on the ancestor side)', async () => {
        mockDag({
          [hashA]: { children: [hashB], parents: [] },
          [hashB]: { children: [hashC], parents: [hashA] },
          [hashC]: { children: [], parents: [hashB] },
        });
        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getProvenanceChainResult(hashC, 1);
        expect(result.records.map((r) => r.dataHash)).toEqual([hashC, hashB]);
        expect(result.complete).toBe(false);
        expect(result.truncated).toEqual([hashB]);
      });

      it('fails closed: a frontier node whose parents lookup fails counts as truncated', async () => {
        mockDag({
          [hashA]: { children: [hashB], parents: [] },
          [hashB]: { children: [], parents: new Error('rpc down') },
        });
        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getProvenanceChainResult(SAMPLE_HASH, 1);
        expect(result.records.map((r) => r.dataHash)).toEqual([hashA, hashB]);
        expect(result.complete).toBe(false);
        expect(result.truncated).toEqual([hashB]);
      });

      it('getProvenanceChain does not look up the frontier (no extra RPC calls)', async () => {
        mockDag({
          [hashA]: { children: [hashB], parents: [] },
          [hashB]: { children: [], parents: [hashA] },
        });
        const client = new ChainClient({ chain: 'base-sepolia' });
        await client.getProvenanceChain(SAMPLE_HASH, 1);
        expect(calledFunctions().filter((f) => f === 'getTransformationParents')).toHaveLength(1);
      });

      it('an unregistered start hash gives no records and a complete result', async () => {
        mockDag({});
        const client = new ChainClient({ chain: 'base-sepolia' });
        await expect(client.getProvenanceChainResult(SAMPLE_HASH)).resolves.toEqual({ records: [], complete: true, truncated: [] });
      });

      it('getProvenanceChain still returns the plain array', async () => {
        mockDag({ [hashA]: { children: [hashB], parents: [] }, [hashB]: { children: [], parents: [hashA] } });
        const client = new ChainClient({ chain: 'base-sepolia' });
        const chain = await client.getProvenanceChain(SAMPLE_HASH, 1);
        expect(Array.isArray(chain)).toBe(true);
        expect(Object.keys(chain)).toEqual(['0', '1']);
      });
    });

    it('starting from the leaf, walks ancestors and the leaf carries its parent edge', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [hashC], parents: [hashA] },
        [hashC]: { children: [], parents: [hashB] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const chain = await client.getProvenanceChain(hashC);

      expect(chain.map((r) => r.dataHash)).toEqual([hashC, hashB, hashA]);
      expect(chain[0]!.parents).toEqual([hashB]);
    });

    it('takes children from transformationLinks: one RPC lookup per expanded node besides the record', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [], parents: [hashA] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      await client.getProvenanceChain(SAMPLE_HASH);

      expect(calledFunctions()).not.toContain('getChildHashes');
      expect(calledFunctions()).toEqual([
        'getDataRecord', 'getTransformationParents', 'getDataRecord', 'getTransformationParents',
      ]);
    });

    it('should respect maxDepth', async () => {
      mockDag({ [hashA]: { children: [], parents: [] } });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const chain = await client.getProvenanceChain(SAMPLE_HASH, 1);

      expect(chain).toHaveLength(1);
    });

    it('should handle cycles gracefully', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [hashA], parents: [hashA] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const chain = await client.getProvenanceChain(SAMPLE_HASH);

      // Should visit both A and B, but not revisit A
      expect(chain).toHaveLength(2);
    });

    it('fails closed when a linked hash reads as unregistered (inconsistent read)', async () => {
      // hashB is linked as a child but reads as unregistered; the contract never
      // links an unregistered hash, so this must not silently drop the branch
      mockDag({
        [hashA]: { children: [hashB, hashC], parents: [] },
        [hashC]: { children: [], parents: [hashA] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getProvenanceChain(SAMPLE_HASH)).rejects.toThrow(DataNotRegisteredError);
    });

    it('returns [] for an unregistered start hash', async () => {
      mockDag({});

      const client = new ChainClient({ chain: 'base-sepolia' });
      expect(await client.getProvenanceChain(SAMPLE_HASH)).toEqual([]);
    });

    it('leaves parents undefined on nodes at maxDepth, whose parents were not fetched', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [], parents: [hashA] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const chain = await client.getProvenanceChain(SAMPLE_HASH, 1);

      expect(chain).toHaveLength(2);
      expect(chain[0]!.parents).toEqual([]);
      expect(chain[1]!.parents).toBeUndefined();
      expect(calledFunctions()).toEqual(['getDataRecord', 'getTransformationParents', 'getDataRecord']);
    });

    it('fails closed when a parent lookup fails, instead of returning a lineage missing a branch', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [], parents: new Error('rpc down') },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getProvenanceChain(SAMPLE_HASH)).rejects.toThrow(ChainConnectionError);
      // The error names the node and depth the traversal stopped at
      await expect(client.getProvenanceChain(SAMPLE_HASH)).rejects.toThrow(`failed at ${hashB} (depth 1)`);
    });

    it('fails closed when a record lookup fails mid-traversal, keeping the original as cause', async () => {
      const rpcError = new Error('429 Too Many Requests');
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [], parents: [hashA], record: rpcError },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const error = await client.getProvenanceChain(SAMPLE_HASH).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ChainConnectionError);
      expect((error as Error).message).toContain(`failed at ${hashB} (depth 1)`);
      expect(((error as Error).cause as Error).message).toContain('429 Too Many Requests');
    });

    it('returns [] for an unregistered start hash even if its parents lookup fails', async () => {
      mockDag({});
      const base = mockReadContract.getMockImplementation()!;
      mockReadContract.mockImplementation((req: { functionName: string; args: [Hex] }) =>
        req.functionName === 'getTransformationParents'
          ? Promise.reject(new Error('rpc down'))
          : (base(req) as Promise<unknown>),
      );

      const client = new ChainClient({ chain: 'base-sepolia' });
      expect(await client.getProvenanceChain(SAMPLE_HASH)).toEqual([]);
    });

    it('queues each node once even when both edge directions reach it', async () => {
      mockDag({
        [hashA]: { children: [hashB, hashC], parents: [] },
        [hashB]: { children: [hashC], parents: [hashA] },
        [hashC]: { children: [], parents: [hashA, hashB] },
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const chain = await client.getProvenanceChain(SAMPLE_HASH);

      expect(chain.map((r) => r.dataHash)).toEqual([hashA, hashB, hashC]);
      expect(calledFunctions().filter((f) => f === 'getDataRecord')).toHaveLength(3);
    });

    it('rejects a NaN maxDepth instead of traversing without a limit', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getProvenanceChain(SAMPLE_HASH, NaN)).rejects.toThrow(/must not be NaN/);
      await expect(client.getProvenanceChain(SAMPLE_HASH, NaN)).rejects.toThrow(ChainValidationError);
      expect(mockReadContract).not.toHaveBeenCalled();
    });

    it('coerces maxDepth like before (numeric strings, null) and floors fractions', async () => {
      mockDag({
        [hashA]: { children: [hashB], parents: [] },
        [hashB]: { children: [hashC], parents: [hashA] },
        [hashC]: { children: [], parents: [hashB] },
      });
      const client = new ChainClient({ chain: 'base-sepolia' });

      // 1.5 floors to 1: B (depth 1) is returned but not expanded, so C is not reached
      expect(await client.getProvenanceChain(SAMPLE_HASH, 1.5)).toHaveLength(2);
      // Untyped JS callers: the clamp always coerced these
      expect(await client.getProvenanceChain(SAMPLE_HASH, '1' as unknown as number)).toHaveLength(2);
      expect(await client.getProvenanceChain(SAMPLE_HASH, null as unknown as number)).toHaveLength(2); // clamps to 1
    });
  });

  describe('getUserDataRecordsCount', () => {
    it('should return count', async () => {
      mockReadContract.mockResolvedValueOnce(BigInt(5));

      const client = new ChainClient({ chain: 'base-sepolia' });
      const count = await client.getUserDataRecordsCount(MOCK_ADDRESS);

      expect(count).toBe(5);
    });

    it('should throw on invalid address', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getUserDataRecordsCount('bad')).rejects.toThrow('Invalid Ethereum address');
    });
  });

  describe('getUserDataRecordsPaginated', () => {
    it('should return paginated hashes', async () => {
      mockReadContract.mockResolvedValueOnce([SAMPLE_HASH_0X]);

      const client = new ChainClient({ chain: 'base-sepolia' });
      const hashes = await client.getUserDataRecordsPaginated(MOCK_ADDRESS, 0, 10);

      expect(hashes).toEqual([SAMPLE_HASH_0X]);
    });

    it('should throw on invalid address', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getUserDataRecordsPaginated('bad', 0, 10)).rejects.toThrow('Invalid Ethereum address');
    });
  });

  describe('supportsTransformationLinks', () => {
    it('should return true when contract supports v2', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      mockReadContract.mockResolvedValueOnce([]);

      const result = await client.supportsTransformationLinks();
      expect(result).toBe(true);
    });

    it('should return false when contract reverts (v1)', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      mockReadContract.mockRejectedValueOnce(new Error('execution reverted'));

      const result = await client.supportsTransformationLinks();
      expect(result).toBe(false);
    });
  });

  describe('healthCheck', () => {
    it('should return true when connected', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      mockReadContract.mockResolvedValueOnce(0n);

      const result = await client.healthCheck();
      expect(result).toBe(true);
    });

    it('should return false when disconnected', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      mockReadContract.mockRejectedValueOnce(new Error('connection failed'));

      const result = await client.healthCheck();
      expect(result).toBe(false);
    });
  });

  describe('getBalance', () => {
    it('should throw SignerRequiredError without signer', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(client.getBalance()).rejects.toThrow(SignerRequiredError);
    });

    it('should return balance info', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      (client as any).publicClient.getBalance = vi.fn().mockResolvedValue(BigInt('1000000000000000000'));

      const balance = await client.getBalance();

      expect(balance.address).toBe(MOCK_ADDRESS);
      expect(balance.balanceWei).toBe(BigInt('1000000000000000000'));
      expect(balance.balanceEth).toBe('1');
      expect(balance.chain).toBe('base-sepolia');
    });
  });

  // ─── v2 Write Operations ─────────────────────────────────────

  describe('mergeTransform', () => {
    it('should throw SignerRequiredError without signer', async () => {
      const client = new ChainClient({ chain: 'base-sepolia' });
      await expect(
        client.mergeTransform([SAMPLE_HASH, 'cd'.repeat(32)], 'ee'.repeat(32), 'merged')
      ).rejects.toThrow(SignerRequiredError);
    });

    it('should throw on fewer than 2 source hashes', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(
        client.mergeTransform([SAMPLE_HASH], 'ee'.repeat(32), 'merged')
      ).rejects.toThrow(ChainValidationError);
      await expect(
        client.mergeTransform([SAMPLE_HASH], 'ee'.repeat(32), 'merged')
      ).rejects.toThrow('at least 2');
    });

    it('should throw on more than 50 source hashes', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const sources = Array.from({ length: 51 }, (_, i) =>
        `${i.toString(16).padStart(2, '0')}`.repeat(32)
      );
      await expect(
        client.mergeTransform(sources, 'ee'.repeat(32), 'merged')
      ).rejects.toThrow(ChainValidationError);
      await expect(
        client.mergeTransform(sources, 'ee'.repeat(32), 'merged')
      ).rejects.toThrow('exceeds maximum of 50');
    });

    it('should merge transform and return result', async () => {
      // 1st call: getTransformationParents check (no duplicates)
      mockReadContract.mockResolvedValueOnce([]);
      // 2nd call: verifyOnChain (new hash not registered)
      mockReadContract.mockResolvedValueOnce([ZERO_HASH, '0x' + '00'.repeat(20), BigInt(0), '', ZERO_HASH, 0]);
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataMerged'),
        blockNumber: BigInt(200),
        gasUsed: BigInt(100000),
      });

      const hashB = 'cd'.repeat(32);
      const hashMerged = 'ee'.repeat(32);
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.mergeTransform(
        [SAMPLE_HASH, hashB],
        hashMerged,
        'combined datasets',
        'merged-dataset',
      );

      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(result.sourceHashes).toEqual([SAMPLE_HASH_0X, `0x${hashB}`]);
      expect(result.newHash).toBe(`0x${hashMerged}`);
      expect(result.description).toBe('combined datasets');
      expect(result.newDataType).toBe('merged-dataset');
    });

    it('should default newDataType to "merged"', async () => {
      mockReadContract.mockResolvedValueOnce([]); // getTransformationParents check
      // verifyOnChain (not registered)
      mockReadContract.mockResolvedValueOnce([ZERO_HASH, '0x' + '00'.repeat(20), BigInt(0), '', ZERO_HASH, 0]);
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataMerged'),
        blockNumber: BigInt(201),
        gasUsed: BigInt(100000),
      });

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      const result = await client.mergeTransform(
        [SAMPLE_HASH, 'cd'.repeat(32)],
        'ee'.repeat(32),
        'merged two files',
      );

      expect(result.newDataType).toBe('merged');
    });

    it('should throw on duplicate merge', async () => {
      // getTransformationParents returns existing parents
      mockReadContract.mockResolvedValueOnce([SAMPLE_HASH_0X, `0x${'cd'.repeat(32)}`]);

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });

      await expect(
        client.mergeTransform([SAMPLE_HASH, 'cd'.repeat(32)], 'ee'.repeat(32), 'merged')
      ).rejects.toThrow('already has transformation parents');
    });

    it('should throw when new hash is already registered (merge)', async () => {
      const hashMerged = 'ee'.repeat(32);
      // 1st call: getTransformationParents (no duplicates)
      mockReadContract.mockResolvedValueOnce([]);
      // 2nd call: verifyOnChain — new hash IS registered
      mockReadContract.mockResolvedValueOnce([`0x${hashMerged}`, MOCK_ADDRESS, BigInt(1700000000), 'dataset', ZERO_HASH, 0]);

      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });

      await expect(
        client.mergeTransform([SAMPLE_HASH, 'cd'.repeat(32)], hashMerged, 'merged')
      ).rejects.toThrow('already registered on-chain');
    });

    it('surfaces a failed pre-check instead of sending blind (#116)', async () => {
      mockReadContract.mockRejectedValueOnce(new Error('RPC timeout'));
      const signer = createMockSigner();
      const send = vi.spyOn(signer, 'sendTransaction');
      const client = new ChainClient({ chain: 'base-sepolia', signer });

      await expect(client.mergeTransform([SAMPLE_HASH, 'cd'.repeat(32)],
        'ee'.repeat(32),
        'merged',)).rejects.toThrow(ChainConnectionError);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('storageRef in getDataRecord', () => {
    it('should include storageRef when non-zero', async () => {
      const STORAGE_REF_0X: Hex = `0x${'dd'.repeat(32)}`;
      mockReadContract.mockResolvedValueOnce({
        dataHash: SAMPLE_HASH_0X,
        owner: MOCK_ADDRESS,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        storageRef: STORAGE_REF_0X,
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const record = await client.getDataRecord(SAMPLE_HASH);

      expect(record.storageRef).toBe(STORAGE_REF_0X);
    });

    it('should omit storageRef when zero', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: SAMPLE_HASH_0X,
        owner: MOCK_ADDRESS,
        timestamp: BigInt(1700000000),
        dataType: 'dataset',
        storageRef: ZERO_HASH,
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const client = new ChainClient({ chain: 'base-sepolia' });
      const record = await client.getDataRecord(SAMPLE_HASH);

      expect(record.storageRef).toBeUndefined();
    });
  });

  describe('cleanTransactionError (#79)', () => {
    it('should clean verbose viem error messages', async () => {
      const verboseError = new Error(
        'The contract function "registerData" reverted with the following reason:\nExecution reverted\n\n' +
        'Contract Call:\n  address: 0x1234...\n  function: registerData(bytes32,string)\n  args: (0xab...)\n\n' +
        'Docs: https://viem.sh/docs/...\n\nVersion: viem@1.0.0'
      );

      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn().mockRejectedValue(verboseError);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer, retry: { maxRetries: 0 } });

      try {
        await client.anchor(SAMPLE_HASH, 'dataset');
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ChainTransactionError);
        const txError = error as ChainTransactionError;
        // Should contain the first meaningful line, not the verbose details
        expect(txError.message).toContain('Execution reverted');
        expect(txError.message).not.toContain('Contract Call:');
        expect(txError.message).not.toContain('Docs:');
        expect(txError.originalError).toBe(verboseError);
      }
    });

    it('should preserve short error messages as-is', async () => {
      const shortError = new Error('insufficient funds for gas');

      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn().mockRejectedValue(shortError);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer, retry: { maxRetries: 0 } });

      try {
        await client.anchor(SAMPLE_HASH, 'dataset');
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ChainTransactionError);
        const txError = error as ChainTransactionError;
        expect(txError.message).toBe('Transaction failed: insufficient funds for gas');
        expect(txError.originalError).toBe(shortError);
      }
    });

    it('should extract revert reason from Hardhat-style error', async () => {
      const revertError = new Error(
        "Error: VM Exception while processing transaction: reverted with reason string 'New data hash already exists'"
      );

      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        storageRef: ZERO_HASH,
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn().mockRejectedValue(revertError);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer, retry: { maxRetries: 0 } });

      try {
        await client.anchor(SAMPLE_HASH, 'dataset');
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ChainTransactionError);
        const txError = error as ChainTransactionError;
        expect(txError.message).toBe('Transaction failed: New data hash already exists');
      }
    });

    it('should extract message from raw RPC error objects (not [object Object])', async () => {
      // EIP-1193 providers may throw plain objects, not Error instances
      const rpcError = { message: "reverted with reason string 'Not the owner of the original data'", code: -32603 };

      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        storageRef: ZERO_HASH,
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn().mockRejectedValue(rpcError);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer, retry: { maxRetries: 0 } });

      try {
        await client.anchor(SAMPLE_HASH, 'dataset');
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ChainTransactionError);
        const txError = error as ChainTransactionError;
        expect(txError.message).toContain('Not the owner');
        expect(txError.message).not.toContain('[object Object]');
      }
    });

    it('should truncate very long cleaned messages', async () => {
      const longError = new Error('A'.repeat(300));

      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn().mockRejectedValue(longError);
      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({ chain: 'base-sepolia', signer, retry: { maxRetries: 0 } });

      try {
        await client.anchor(SAMPLE_HASH, 'dataset');
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ChainTransactionError);
        const txError = error as ChainTransactionError;
        // "Transaction failed: " (20) + 200 (truncated) = ~220
        expect(txError.message.length).toBeLessThan(250);
        expect(txError.message).toContain('...');
      }
    });
  });

  describe('chain retry (#77)', () => {
    it('should retry on nonce-too-low and succeed', async () => {
      // Pre-check: hash not registered
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn()
        .mockRejectedValueOnce(new Error('nonce too low'))
        .mockResolvedValueOnce(MOCK_TX_HASH);

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(300),
        gasUsed: BigInt(50000),
      });

      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({
        chain: 'base-sepolia',
        signer,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      });

      const result = await client.anchor(SAMPLE_HASH, 'dataset');
      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(sendTransaction).toHaveBeenCalledTimes(2);
    });

    it('should retry on nonce-too-high and succeed', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn()
        .mockRejectedValueOnce(new Error('nonce too high'))
        .mockResolvedValueOnce(MOCK_TX_HASH);

      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs: eventLogs('DataRegistered'),
        blockNumber: BigInt(301),
        gasUsed: BigInt(50000),
      });

      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({
        chain: 'base-sepolia',
        signer,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      });

      const result = await client.anchor(SAMPLE_HASH, 'dataset');
      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(sendTransaction).toHaveBeenCalledTimes(2);
    });

    it('does not retry on replacement-underpriced: a tx with that nonce is already pending (#123)', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn()
        .mockRejectedValueOnce(new Error('replacement underpriced'))
        .mockResolvedValueOnce(MOCK_TX_HASH);

      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({
        chain: 'base-sepolia',
        signer,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      });

      const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ChainTransactionError);
      expect((error as Error).message).toContain('already pending');
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      expect(mockWaitForTransactionReceipt).not.toHaveBeenCalled();
    });

    it('does not retry on already-known and says the tx may still confirm (#123)', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn()
        .mockRejectedValueOnce(new Error('already known'))
        .mockResolvedValueOnce(MOCK_TX_HASH);

      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({
        chain: 'base-sepolia',
        signer,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      });

      const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ChainTransactionError);
      expect((error as Error).message).toContain('may still confirm');
      expect((error as Error).message).toContain('do not resend');
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    it.each(['AlreadyKnown', 'Transaction already imported', 'known transaction: 0x1234'])(
      'reports the node answer "%s" from a wallet signer as not confirmed (#123)',
      async (message) => {
        mockReadContract.mockResolvedValueOnce({
          dataHash: ZERO_HASH,
          owner: '0x' + '00'.repeat(20),
          timestamp: BigInt(0),
          dataType: '',
          transformationLinks: [],
          accessors: [],
          status: 0,
        });
        const sendTransaction = vi.fn().mockRejectedValue(new Error(message));
        const client = new ChainClient({
          chain: 'base-sepolia',
          signer: { ...createMockSigner(), sendTransaction },
          retry: { maxRetries: 2, baseDelayMs: 1 },
        });

        const error = await client.anchor(SAMPLE_HASH, 'dataset').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ChainTransactionError);
        expect((error as Error).message).toContain('may still confirm');
        expect((error as Error).message).toContain('do not resend');
        expect(sendTransaction).toHaveBeenCalledTimes(1);
      },
    );

    it('should not retry on non-transient errors', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn()
        .mockRejectedValue(new Error('insufficient funds for gas'));

      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({
        chain: 'base-sepolia',
        signer,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      });

      await expect(client.anchor(SAMPLE_HASH, 'dataset')).rejects.toThrow('insufficient funds');
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('should throw after exhausting retries', async () => {
      mockReadContract.mockResolvedValueOnce({
        dataHash: ZERO_HASH,
        owner: '0x' + '00'.repeat(20),
        timestamp: BigInt(0),
        dataType: '',
        transformationLinks: [],
        accessors: [],
        status: 0,
      });

      const sendTransaction = vi.fn()
        .mockRejectedValue(new Error('nonce too low'));

      const signer: ChainSigner = {
        getAddress: () => Promise.resolve(MOCK_ADDRESS),
        getChainId: () => Promise.resolve(84532),
        sendTransaction,
      };
      const client = new ChainClient({
        chain: 'base-sepolia',
        signer,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      });

      await expect(client.anchor(SAMPLE_HASH, 'dataset')).rejects.toThrow(ChainTransactionError);
      // 1 initial + 2 retries = 3 calls
      expect(sendTransaction).toHaveBeenCalledTimes(3);
    });
  });

  describe('storageRef support (#90)', () => {
    const STORAGE_REF = 'cd'.repeat(32);
    const STORAGE_REF_0X: Hex = `0x${STORAGE_REF}`;

    describe('anchor with storageRef', () => {
      it('should anchor with optional storageRef', async () => {
        // Pre-check: hash not registered
        mockReadContract.mockResolvedValueOnce({
          dataHash: ZERO_HASH,
          owner: '0x' + '00'.repeat(20),
          timestamp: BigInt(0),
          dataType: '',
          transformationLinks: [],
          accessors: [],
          status: 0,
        });

        mockWaitForTransactionReceipt.mockResolvedValueOnce({
          status: 'success',
          logs: eventLogs('DataRegistered'),
          blockNumber: BigInt(12345),
          gasUsed: BigInt(55000),
        });

        const signer = createMockSigner();
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const result = await client.anchor(SAMPLE_HASH, 'dataset', STORAGE_REF);

        expect(result.dataHash).toBe(SAMPLE_HASH_0X);
        expect(result.storageRef).toBe(STORAGE_REF_0X);
        expect(result.dataType).toBe('dataset');
      });

      it('should anchor without storageRef (backward compatible)', async () => {
        mockReadContract.mockResolvedValueOnce({
          dataHash: ZERO_HASH,
          owner: '0x' + '00'.repeat(20),
          timestamp: BigInt(0),
          dataType: '',
          transformationLinks: [],
          accessors: [],
          status: 0,
        });

        mockWaitForTransactionReceipt.mockResolvedValueOnce({
          status: 'success',
          logs: eventLogs('DataRegistered'),
          blockNumber: BigInt(12345),
          gasUsed: BigInt(50000),
        });

        const signer = createMockSigner();
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const result = await client.anchor(SAMPLE_HASH, 'dataset');

        expect(result.dataHash).toBe(SAMPLE_HASH_0X);
        expect(result.storageRef).toBeUndefined();
      });
    });

    describe('anchorFor with storageRef', () => {
      it('should anchorFor with optional storageRef', async () => {
        mockReadContract.mockResolvedValueOnce({
          dataHash: ZERO_HASH,
          owner: '0x' + '00'.repeat(20),
          timestamp: BigInt(0),
          dataType: '',
          transformationLinks: [],
          accessors: [],
          status: 0,
        });

        mockWaitForTransactionReceipt.mockResolvedValueOnce({
          status: 'success',
          logs: eventLogs('DataRegistered'),
          blockNumber: BigInt(100),
          gasUsed: BigInt(60000),
        });

        const signer = createMockSigner();
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const result = await client.anchorFor(SAMPLE_HASH, 'dataset', DATA_OWNER, STORAGE_REF);

        expect(result.storageRef).toBe(STORAGE_REF_0X);
        expect(result.owner).toBe(DATA_OWNER);
      });

      it('should anchorFor without storageRef (backward compatible)', async () => {
        mockReadContract.mockResolvedValueOnce({
          dataHash: ZERO_HASH,
          owner: '0x' + '00'.repeat(20),
          timestamp: BigInt(0),
          dataType: '',
          transformationLinks: [],
          accessors: [],
          status: 0,
        });

        mockWaitForTransactionReceipt.mockResolvedValueOnce({
          status: 'success',
          logs: eventLogs('DataRegistered'),
          blockNumber: BigInt(100),
          gasUsed: BigInt(60000),
        });

        const signer = createMockSigner();
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const result = await client.anchorFor(SAMPLE_HASH, 'dataset', DATA_OWNER);

        expect(result.storageRef).toBeUndefined();
      });
    });

    it('should reject invalid storageRef format', async () => {
      const signer = createMockSigner();
      const client = new ChainClient({ chain: 'base-sepolia', signer });
      await expect(client.anchor(SAMPLE_HASH, 'dataset', 'not-a-valid-hash')).rejects.toThrow(
        'Invalid data hash'
      );
    });

    describe('getDataHashByStorageRef', () => {
      it('should return data hash for a known storage ref', async () => {
        mockReadContract.mockResolvedValueOnce(SAMPLE_HASH_0X);

        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getDataHashByStorageRef(STORAGE_REF);

        expect(result).toBe(SAMPLE_HASH_0X);
      });

      it('should return null for unknown storage ref', async () => {
        mockReadContract.mockResolvedValueOnce(ZERO_HASH);

        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getDataHashByStorageRef(STORAGE_REF);

        expect(result).toBeNull();
      });

      it('should accept 0x-prefixed storage ref', async () => {
        mockReadContract.mockResolvedValueOnce(SAMPLE_HASH_0X);

        const client = new ChainClient({ chain: 'base-sepolia' });
        const result = await client.getDataHashByStorageRef(STORAGE_REF_0X);

        expect(result).toBe(SAMPLE_HASH_0X);
      });
    });

    describe('batchAnchor with storageRef', () => {
      it('should batch anchor with storageRefs', async () => {
        mockWaitForTransactionReceipt.mockResolvedValueOnce({
          status: 'success',
          logs: eventLogs('DataRegistered', 2),
          blockNumber: BigInt(200),
          gasUsed: BigInt(100000),
        });

        const signer = createMockSigner();
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const result = await client.batchAnchor([
          { dataHash: SAMPLE_HASH, dataType: 'dataset', storageRef: STORAGE_REF },
          { dataHash: 'ee'.repeat(32), dataType: 'document' },
        ]);

        expect(result.count).toBe(2);
      });

      it('should batch anchor without storageRefs (backward compatible)', async () => {
        mockWaitForTransactionReceipt.mockResolvedValueOnce({
          status: 'success',
          logs: eventLogs('DataRegistered', 2),
          blockNumber: BigInt(200),
          gasUsed: BigInt(80000),
        });

        const signer = createMockSigner();
        const client = new ChainClient({ chain: 'base-sepolia', signer });
        const result = await client.batchAnchor([
          { dataHash: SAMPLE_HASH, dataType: 'dataset' },
          { dataHash: 'ee'.repeat(32), dataType: 'document' },
        ]);

        expect(result.count).toBe(2);
      });
    });
  });

  describe('setStorageRef', () => {
    const STORAGE_REF = 'cd'.repeat(32);
    const STORAGE_REF_0X: Hex = `0x${STORAGE_REF}`;
    let sendTransaction: ReturnType<typeof vi.fn<[unknown], Promise<Hex>>>;
    let client: ChainClient;

    beforeEach(() => {
      sendTransaction = vi.fn<[unknown], Promise<Hex>>().mockResolvedValue(MOCK_TX_HASH);
      client = new ChainClient({
        chain: 'base-sepolia',
        signer: { ...createMockSigner(), sendTransaction },
      });
    });

    /** A successful receipt carrying the given logs */
    const receipt = (logs: unknown[]) =>
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'success',
        logs,
        blockNumber: BigInt(108),
        gasUsed: BigInt(47000),
      });

    it('should throw SignerRequiredError without signer', async () => {
      const readOnly = new ChainClient({ chain: 'base-sepolia' });
      await expect(readOnly.setStorageRef(SAMPLE_HASH, STORAGE_REF)).rejects.toThrow(SignerRequiredError);
    });

    it('should link a storage reference to an existing record', async () => {
      receipt(eventLogs('StorageRefLinked'));

      const result = await client.setStorageRef(SAMPLE_HASH, STORAGE_REF);

      expect(result.txHash).toBe(MOCK_TX_HASH);
      expect(result.blockNumber).toBe(108);
      expect(result.gasUsed).toBe(BigInt(47000));
      expect(result.explorerUrl).toContain(MOCK_TX_HASH);
      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
      expect(result.storageRef).toBe(STORAGE_REF_0X);
    });

    it('should send the contract\'s setStorageRef(bytes32,bytes32) to the contract, on the preset\'s chain', async () => {
      receipt(eventLogs('StorageRefLinked'));

      await client.setStorageRef(SAMPLE_HASH, STORAGE_REF);

      expect(sendTransaction).toHaveBeenCalledTimes(1);
      expect(sendTransaction).toHaveBeenCalledWith({
        to: BASE_SEPOLIA.contractAddress,
        data: `${toFunctionSelector('setStorageRef(bytes32,bytes32)')}${SAMPLE_HASH}${STORAGE_REF}`,
        chainId: 84532,
      });
    });

    it('should accept a 0x-prefixed hash and storage ref', async () => {
      receipt(eventLogs('StorageRefLinked'));

      const result = await client.setStorageRef(SAMPLE_HASH_0X, STORAGE_REF_0X);

      expect(result.dataHash).toBe(SAMPLE_HASH_0X);
      expect(result.storageRef).toBe(STORAGE_REF_0X);
    });

    // Refused locally: no RPC read, no chain check, nothing sent. Contract source:
    // "Invalid storage ref" (zero) and "Storage ref cannot equal data hash".
    it.each<[string, string, RegExp]>([
      ['the zero storage ref', ZERO_HASH, /storageRef.*zero/],
      ['a storage ref equal to the data hash', SAMPLE_HASH_0X.toUpperCase().replace('0X', '0x'), /storageRef.*differ/],
      ['an encrypted (128-hex) Swarm reference', 'cd'.repeat(64), /encrypted.*bytes32/],
      ['a malformed storage ref', 'not-a-valid-hash', /Invalid data hash/],
    ])('should refuse %s before any network call', async (_name, storageRef, pattern) => {
      const error = await client.setStorageRef(SAMPLE_HASH, storageRef).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ChainValidationError);
      expect((error as Error).message).toMatch(pattern);
      expect(mockReadContract).not.toHaveBeenCalled();
      expect(mockGetChainId).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('should refuse when the RPC is on another chain, before sending', async () => {
      mockGetChainId.mockResolvedValue(8453);

      const error = await client.setStorageRef(SAMPLE_HASH, STORAGE_REF).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ChainConfigurationError);
      expect((error as Error).message).toMatch(/RPC is on chain 8453.*chain 84532/);
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('should refuse when the signer is on another chain, before sending', async () => {
      const onMainnet = new ChainClient({
        chain: 'base-sepolia',
        signer: { ...createMockSigner(), getChainId: () => Promise.resolve(1), sendTransaction },
      });

      const error = await onMainnet.setStorageRef(SAMPLE_HASH, STORAGE_REF).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ChainConfigurationError);
      expect((error as Error).message).toMatch(/signer is on chain 1/);
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('should refuse to write to an address without contract code', async () => {
      mockGetBytecode.mockResolvedValue(undefined);

      const error = await client.setStorageRef(SAMPLE_HASH, STORAGE_REF).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ChainConfigurationError);
      expect((error as Error).message).toMatch(/No contract code/);
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('should throw, with the tx hash, when the receipt has no StorageRefLinked event', async () => {
      // Another event of the contract does not confirm this write
      receipt(eventLogs('DataRegistered'));

      const error = await client.setStorageRef(SAMPLE_HASH, STORAGE_REF).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ChainTransactionError);
      expect((error as ChainTransactionError).txHash).toBe(MOCK_TX_HASH);
      expect((error as Error).message).toMatch(/0 of 1 expected StorageRefLinked/);
    });

    it('should not count a StorageRefLinked event from another address', async () => {
      receipt(eventLogs('StorageRefLinked', 1, '0x9999999999999999999999999999999999999999'));

      await expect(client.setStorageRef(SAMPLE_HASH, STORAGE_REF)).rejects.toThrow(ChainTransactionError);
    });

    it('should throw on reverted transaction', async () => {
      mockWaitForTransactionReceipt.mockResolvedValueOnce({
        status: 'reverted',
        logs: [],
        blockNumber: BigInt(108),
        gasUsed: BigInt(47000),
      });

      await expect(client.setStorageRef(SAMPLE_HASH, STORAGE_REF)).rejects.toThrow('Transaction reverted');
    });

    // Chain-state reverts are not checked locally: the contract's reason must reach the caller
    it.each(['Storage ref already set', 'Storage ref already mapped', 'Not the owner'])(
      'should keep the contract\'s revert reason \'%s\' when the send is refused',
      async (reason) => {
        const revertError = new Error(
          `Error: VM Exception while processing transaction: reverted with reason string '${reason}'`
        );
        sendTransaction.mockRejectedValue(revertError);

        const error = await client.setStorageRef(SAMPLE_HASH, STORAGE_REF).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ChainTransactionError);
        expect((error as Error).message).toBe(`Transaction failed: ${reason}`);
        expect((error as ChainTransactionError).originalError).toBe(revertError);
        expect(sendTransaction).toHaveBeenCalledTimes(1);
      }
    );

    it('should keep the tx hash and the event to wait for when the receipt times out', async () => {
      mockWaitForTransactionReceipt.mockRejectedValueOnce(new Error('Timed out while waiting for transaction'));

      const error = await client.setStorageRef(SAMPLE_HASH, STORAGE_REF).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ReceiptTimeoutError);
      expect((error as ReceiptTimeoutError).txHash).toBe(MOCK_TX_HASH);
      expect((error as ReceiptTimeoutError).expected).toEqual({ event: 'StorageRefLinked' });
    });
  });
});

describe('a signer whose getAddress() fails (#202)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadContract.mockReset();
    mockWaitForTransactionReceipt.mockReset();
    mockGetChainId.mockResolvedValue(84532);
    mockGetBytecode.mockResolvedValue('0x6080');
  });

  const failingSigner = (error: unknown) => {
    const sendTransaction = vi.fn(() => Promise.resolve(MOCK_TX_HASH));
    const signer: ChainSigner = {
      getAddress: () => Promise.reject(error),
      getChainId: () => Promise.resolve(84532),
      sendTransaction,
    };
    return { signer, sendTransaction };
  };
  const notRegistered = () =>
    mockReadContract.mockResolvedValueOnce({
      dataHash: ZERO_HASH,
      owner: '0x' + '00'.repeat(20),
      timestamp: BigInt(0),
      dataType: '',
      transformationLinks: [],
      accessors: [],
      status: 0,
    });

  const CALLS: Array<[string, (client: ChainClient) => Promise<unknown>]> = [
    ['getBalance', (client) => client.getBalance()],
    ['anchor', (client) => { notRegistered(); return client.anchor(SAMPLE_HASH, 'dataset'); }],
    ['recordAccess', (client) => client.recordAccess(SAMPLE_HASH)],
  ];

  it.each(CALLS)('%s wraps the error in ChainConnectionError without a cause, and sends nothing', async (_name, call) => {
    const walletError = new Error('wallet locked at https://rpc.example/key123');
    const { signer, sendTransaction } = failingSigner(walletError);
    const error = await call(new ChainClient({ chain: 'base-sepolia', signer })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChainConnectionError);
    expect((error as Error).message).toMatch(/^Could not get the signer's address: wallet locked/);
    expect((error as Error).message).not.toContain('key123');
    // A raw signer error is not kept as cause: it carries the RPC URL (#118)
    expect((error as Error).cause).toBeUndefined();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it.each(CALLS)('%s does not print an RPC key from the signer error when the error is inspected', async (_name, call) => {
    const walletError = new Error('request failed at https://x.alchemy.com/v2/SECRETKEY');
    const { signer } = failingSigner(walletError);
    const error = await call(new ChainClient({ chain: 'base-sepolia', signer })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChainConnectionError);
    expect(inspect(error)).not.toContain('SECRETKEY');
  });

  it.each(CALLS)('%s passes a chain error from the signer through unchanged', async (_name, call) => {
    const signerError = new ChainConfigurationError('signer not set up');
    const { signer } = failingSigner(signerError);
    const error = await call(new ChainClient({ chain: 'base-sepolia', signer })).catch((e: unknown) => e);
    expect(error).toBe(signerError);
  });
});
