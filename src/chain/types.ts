/**
 * Chain-specific types for blockchain anchoring
 */

/** Ethereum hex address */
export type Address = `0x${string}`;

/** Hex-encoded value */
export type Hex = `0x${string}`;

/** Data status enum matching the smart contract */
export enum DataStatus {
  ACTIVE = 0,
  RESTRICTED = 1,
  DELETED = 2,
}

/** On-chain transformation link (contract v2 and later) */
export interface TransformationLink {
  newDataHash: string;
  description: string;
}

/**
 * On-chain transformation record.
 * @deprecated Use TransformationLink instead — kept for backward compatibility.
 */
export interface ChainTransformation {
  originalHash: string;
  newHash: string;
  description: string;
}

/** On-chain provenance record returned by getDataRecord */
export interface ChainProvenanceRecord {
  dataHash: string;
  owner: Address;
  timestamp: number;
  dataType: string;
  /** Storage reference (e.g. Swarm reference) linked on-chain, if set */
  storageRef?: string;
  status: DataStatus;
  accessors: Address[];
  /**
   * Child edges (this hash was transformed into each newDataHash). In
   * getProvenanceChain results, may name hashes absent from the chain.
   */
  transformationLinks: TransformationLink[];
  /**
   * Parent hashes (each was transformed into this one). Set only by
   * getProvenanceChain: `[]` means no parents, `undefined` means not fetched
   * (node at maxDepth, or the record came from getDataRecord).
   * May name hashes absent from the returned chain (beyond maxDepth or unregistered).
   */
  parents?: string[];
}

/** Result of getProvenanceChainResult: the records plus whether the traversal covered the whole DAG */
export interface ProvenanceChainResult {
  /** Same records, in the same order, as getProvenanceChain returns */
  records: ChainProvenanceRecord[];
  /**
   * True if maxDepth cut nothing off, so the records are the whole connected
   * DAG. False if a node at maxDepth has a parent or child that was not
   * visited, or its parents could not be looked up.
   */
  complete: boolean;
  /** Hashes of the nodes at maxDepth with an unvisited neighbour or a failed parent lookup (empty when complete) */
  truncated: string[];
}

/** Base result for all write transactions */
export interface TransactionResult {
  txHash: Hex;
  blockNumber: number;
  gasUsed: bigint;
  explorerUrl?: string;
}

/** Result of an anchor (registerData) operation */
export interface AnchorResult extends TransactionResult {
  dataHash: string;
  dataType: string;
  owner: Address;
  /** Storage reference (e.g. Swarm reference) linked on-chain, if provided */
  storageRef?: string;
}

/** Result of a recordAccess operation */
export interface AccessResult extends TransactionResult {
  dataHash: string;
  accessor: Address;
}

/** Result of a recordTransformation operation */
export interface TransformResult extends TransactionResult {
  originalHash: string;
  newHash: string;
  description: string;
}

/** Result of a merge transformation (N-to-1) operation */
export interface MergeTransformResult extends TransactionResult {
  sourceHashes: string[];
  newHash: string;
  description: string;
  newDataType: string;
}

/** Result of a setDataStatus operation */
export interface StatusResult extends TransactionResult {
  dataHash: string;
  newStatus: DataStatus;
}

/** Result of a transferDataOwnership operation */
export interface TransferResult extends TransactionResult {
  dataHash: string;
  newOwner: Address;
}

/** Result of a setDelegate operation */
export interface DelegateResult extends TransactionResult {
  delegate: Address;
  authorized: boolean;
}

/** Result of a setStorageRef operation */
export interface StorageRefResult extends TransactionResult {
  dataHash: string;
  /** Storage reference (e.g. Swarm reference) now linked on-chain */
  storageRef: string;
}

/** Result of a batch operation */
export interface BatchResult extends TransactionResult {
  count: number;
}

/** Wallet balance information */
export interface BalanceInfo {
  address: Address;
  balanceWei: bigint;
  balanceEth: string;
  chain: string;
  contractAddress: Address;
}

/** Chain preset configuration */
export interface ChainPreset {
  chainId: number;
  name: string;
  rpcUrl: string;
  /**
   * RPC URLs tried in order when `rpcUrl` fails (custom presets). The built-in
   * presets keep theirs in PRESET_RPC_FALLBACKS, so spreads don't carry them.
   */
  rpcFallbacks?: string[];
  contractAddress: Address;
  explorerUrl: string;
}

/** Retry configuration for transient failures */
export interface RetryConfig {
  /** Max retry attempts (default: 2) */
  maxRetries?: number;
  /** Base delay in ms, doubled each retry (default: 1000) */
  baseDelayMs?: number;
}

/** Configuration for ChainClient */
export interface ChainClientConfig {
  /** Chain preset name or custom config */
  chain: string | ChainPreset;
  /** Signer for write operations (optional for read-only) */
  signer?: ChainSigner;
  /**
   * Custom RPC URL (overrides the preset's). If it is one of the preset's own
   * URLs, failover to the others stays on; any other URL disables the preset's
   * fallbacks (pass `rpcFallbacks` to set your own).
   */
  rpcUrl?: string;
  /**
   * RPC URLs tried in order when the current one fails. With more than one URL
   * the whole list is tried at most twice per call; a single URL keeps viem's
   * default retries (3). Any error fails over except a contract revert or a user
   * rejection (so 4xx does too). Defaults to the preset's fallbacks unless
   * `rpcUrl` names a URL outside the preset's list. Pass `[]` to disable.
   */
  rpcFallbacks?: string[];
  /** Custom contract address (overrides preset) */
  contractAddress?: Address;
  /** Timeout in ms for waiting for transaction receipts (default: 120_000) */
  txTimeout?: number;
  /** Explicit gas limit for transactions. Skips provider estimation when set. */
  gasLimit?: bigint | number;
  /** Retry config for transient failures (default: 2 retries, 1s base delay) */
  retry?: RetryConfig;
}

/** Minimal signer interface for transaction signing */
export interface ChainSigner {
  /** Get the signer's address */
  getAddress(): Promise<Address>;
  /** Chain the signer sends transactions on; checked against the preset before every write */
  getChainId(): Promise<number>;
  /**
   * Optional: ask the wallet to switch chains (EIP-1193 wallets); called on a
   * mismatch. `chain` describes it, so a wallet that does not know it can add it.
   */
  switchChain?(chainId: number, chain?: { name: string; rpcUrls: string[]; explorerUrl: string }): Promise<void>;
  /** Send a transaction and return the tx hash */
  sendTransaction(tx: {
    to: Address;
    data: Hex;
    gas?: bigint;
    /** Chain the tx must be signed for; EIP-1193 wallets refuse a mismatch */
    chainId?: number;
  }): Promise<Hex>;
}
