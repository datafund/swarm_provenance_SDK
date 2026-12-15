import type { KnownNotary } from './notaries.js';

/**
 * Wallet interface for x402 payment signing.
 * Compatible with viem's WalletClient extended with publicActions, or
 * composed via `toClientEvmSigner(account, publicClient)` from @x402/evm.
 */
export type PaymentWallet = PaymentWalletMethods &
  (
    | { /** Signer address (e.g. from toClientEvmSigner) */ address: `0x${string}` }
    | { /** viem WalletClient: the address is read from its account */ account: { address: `0x${string}` } }
  );

/** Signing and read methods every payment wallet needs (see PaymentWallet). */
export interface PaymentWalletMethods {
  signTypedData(args: {
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
  readContract(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
  }): Promise<unknown>;
}

/**
 * Configuration for x402 automatic payment mode
 */
export interface X402PaymentConfig {
  /** Wallet that signs x402 payment authorizations */
  wallet: PaymentWallet;
  /**
   * Network to pay on (default: 'base-sepolia'). `'base'` (mainnet) or
   * `'base-sepolia'` selects both the x402 v2 (CAIP-2) and v1 identifiers; a
   * CAIP-2 ID (e.g. 'eip155:8453') also works, and implies the v1 name for
   * known chains. Base mainnet requires `maxAmount`. The production gateway
   * (the default) asks for `'base'` (real USDC, so `maxAmount` is required);
   * the staging gateway asks for `'base-sepolia'` (test USDC; this is the
   * default network).
   */
  network?: 'base' | 'base-sepolia' | `${string}:${string}`;
  /**
   * x402 v1 network name (e.g. 'base'). Optional for Base and Base Sepolia:
   * the SDK derives it from `network`, whether `network` is a v1 name or a
   * CAIP-2 ID. Required for any other chain, because the gateway's 402 names
   * the network the v1 way and the SDK has no v1 name for it. Alone, a known
   * name also selects `network`. It must name the same chain as `network`.
   */
  v1Network?: string;
  /**
   * Largest single payment the SDK will sign, in whole tokens as a decimal
   * string (e.g. '0.50' = 50 cents of USDC). Required on Base mainnet, so
   * required on the production gateway (the default), which asks for `'base'`;
   * on testnets it defaults to '1'. A 402 asking for more is refused before signing.
   */
  maxAmount?: string;
  /** Recipients (`payTo`) the SDK may pay. If set, payments to any other address are refused. */
  payTo?: string[];
  /** Longest authorization validity the gateway may ask for, in seconds (default: 600). */
  maxTimeoutSeconds?: number;
  /**
   * Token to pay with. Defaults to the network's USDC; required on networks
   * without a known USDC (payments are refused otherwise).
   */
  asset?: string;
  /** Decimals of `asset` (default: 6, as USDC); required with `asset` */
  assetDecimals?: number;
  /**
   * EIP-712 domain of `asset`: its `name()` and `version()` on chain, e.g.
   * `{ name: 'USD Coin', version: '2' }`. Required with `asset`. A payment
   * whose `extra.name` or `extra.version` differs is refused before signing.
   * For the network's USDC the SDK knows the domain (Base: 'USD Coin' / '2',
   * Base Sepolia: 'USDC' / '2').
   */
  assetDomain?: { name: string; version: string };
  /**
   * Called before a payment is handed to the x402 library for signing, after the
   * checks above passed. Return false (or throw) to refuse it. A payment may
   * still not happen after this returns (signing fails, timeout), so do not
   * count spend here.
   */
  onBeforePayment?: (payment: PaymentRequest) => boolean | void | Promise<boolean | void>;
  /**
   * Pay for reads (GET/HEAD) too. Default false: reads use the free tier
   * (`X-Payment-Mode: free`, rate-limited) and only writes are paid.
   */
  payForReads?: boolean;
  /**
   * Pay for pool stamps (`acquireStamp()`, and `upload()` without `stampId`)
   * when the gateway asks for payment, e.g. after the daily free allowance is
   * spent. Default false: that 402 is not paid and the call fails with a
   * `StampError`. When true, the payment policy above still applies.
   */
  payForPool?: boolean;
}

/** A payment the gateway asked for, as shown to `onBeforePayment` and in refusals */
export interface PaymentRequest {
  /** x402 protocol version of the 402 response */
  x402Version: number;
  /** Network as the gateway named it (CAIP-2 for v2, e.g. 'base-sepolia' for v1) */
  network: string;
  scheme: string;
  /** Token contract */
  asset: string;
  /** Amount in the token's smallest unit (integer string) */
  amount: string;
  /** Recipient */
  payTo: string;
  /** Authorization validity the gateway asked for */
  maxTimeoutSeconds: number;
}

/**
 * Payment mode for gateway access.
 * - 'free': Sends X-Payment-Mode: free header (default, rate-limited)
 * - 'none': No payment header (get raw 402 responses)
 * - X402PaymentConfig: Automatic x402 USDC payments
 */
export type PaymentMode = 'free' | 'none' | X402PaymentConfig;

/** Retry configuration for transient gateway failures */
export interface GatewayRetryConfig {
  /** Max retry attempts (default: 2) */
  maxRetries?: number;
  /** Base delay in ms, doubled each retry (default: 1000) */
  baseDelayMs?: number;
}

/**
 * Configuration options for ProvenanceClient
 */
export interface ProvenanceClientConfig {
  /** Gateway URL (default: https://provenance-gateway.datafund.io) */
  gatewayUrl?: string;
  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number;
  /**
   * Timeout in milliseconds for an attempt that may pay (x402 mode): the 402,
   * signing, and the paid request with its on-chain settlement
   * (default: 120000, or `timeout` if that is longer)
   */
  paidTimeout?: number;
  /** Payment mode for gateway access (default: 'free') */
  payment?: PaymentMode;
  /** Retry config for transient gateway failures (default: 2 retries, 1s delay) */
  retry?: GatewayRetryConfig;
  /**
   * Largest upload the SDK sends, in bytes of the uploaded metadata JSON
   * (default: 10485760, the gateway's default MAX_UPLOAD_SIZE_MB of 10). Base64
   * makes that about 7.5 MiB of content; raw documents about 10 MiB of JSON.
   * Larger uploads throw FILE_TOO_LARGE before a stamp is acquired.
   */
  maxUploadBytes?: number;
}

/**
 * Signs an owner proof (EIP-191 `personal_sign`) for an upload to a stamp you
 * own. A viem `LocalAccount` (`privateKeyToAccount`) or a viem `WalletClient`
 * with an account fits as is, so the x402 `payment.wallet` can be passed directly.
 */
export interface OwnerSigner {
  signMessage(args: { message: string }): Promise<`0x${string}`>;
}

/**
 * Options for uploading provenance data
 */
export interface UploadOptions {
  /** Enable notary signing */
  sign?: 'notary';
  /** Provenance standard identifier */
  standard?: string;
  /**
   * Use existing stamp ID (skip pool acquisition). A 64-hex-character id is
   * sent and stored in lowercase, as Bee batch ids are: the gateway's
   * ownership check does not change the case (#168).
   */
  stampId?: string;
  /** Pool size preset (default: 'small') */
  poolSize?: 'small' | 'medium' | 'large';
  /** Content type of the file */
  contentType?: string;
  /**
   * Idempotency-Key for the paid requests of this upload (x402 mode), 1-255
   * printable ASCII characters. Default: a new random key per call. To retry an
   * upload that failed after paying, pass `error.payment.idempotencyKey` here and
   * `error.payment.stampId` as `stampId`: the gateway then returns the first
   * result instead of charging again.
   */
  idempotencyKey?: string;
  /**
   * Upload raw JSON document without base64 metadata wrapping.
   * When true, the content is embedded directly in the `data` field as a JSON object
   * instead of being base64-encoded. Useful for storing structured records (e.g. file proofs)
   * that should be human-readable on Swarm without decoding.
   * Content must be a JSON string or a plain object.
   */
  raw?: boolean;
  /**
   * Prove that you own `stampId` with a signature instead of a payment
   * (gateways with x402 on). Requires `stampId` (64 hex characters, no `0x`).
   * The upload then uses the free tier (`X-Payment-Mode: free`, rate-limited)
   * and never pays, in any payment mode. Each request attempt signs a new
   * proof, so a browser wallet asks once per attempt. The gateway accepts a
   * proof for 300 seconds either side of its own clock, and only once.
   */
  ownerSigner?: OwnerSigner;
}

/**
 * Options for downloading provenance data
 */
export interface DownloadOptions {
  /** Verify notary signature (default: true if document is signed) */
  verify?: boolean;
  /**
   * Notary address to trust. Without it the SDK uses the address the gateway
   * reports at /api/v1/notary/info, i.e. it trusts the same gateway that served
   * the document. Pin it to verify independently of the gateway.
   */
  notaryAddress?: string;
}

/** Result of checking one signature (see SignatureVerification) */
export interface SignatureCheck {
  index: number;
  /** True only if the signature cryptographically verifies against the expected signer */
  valid: boolean;
  /** Whether the signature's data_hash matches the document's data */
  dataHashValid: boolean;
  /** Address the signature recovers to, if it recovered */
  recoveredAddress?: string;
  /**
   * Set when the signature is not valid only because it is by another known
   * Datafund notary: it recovers to the published notary address of the
   * production or staging gateway, the declared signer is the same, and the
   * data hash matches. Pinning `notaryAddress` to `recoveredAddress` would make
   * it valid. Absent for an unknown signer and for a valid signature. `valid`
   * stays false (#269).
   */
  signerKnownAs?: KnownNotary;
  /** Why the signature is not valid */
  error?: string;
}

/** How a download's notary signatures were verified */
export interface SignatureVerification {
  /** The address signatures were verified against, if one was available */
  expectedSigner?: string;
  /** 'option' = DownloadOptions.notaryAddress; 'gateway' = /notary/info; 'none' = no address */
  expectedSignerSource: 'option' | 'gateway' | 'none';
  /** Per-signature results, in document order */
  results: SignatureCheck[];
  /** Why no expected signer was available, e.g. the notary lookup failed */
  error?: string;
}

/**
 * Provenance metadata that wraps the file content
 */
export interface ProvenanceMetadata {
  /** Base64 encoded file content */
  data: string;
  /** SHA256 hash of original file content */
  content_hash: string;
  /** Postage stamp ID used for upload */
  stamp_id: string;
  /** Optional provenance standard identifier */
  provenance_standard?: string;
  /** Optional encryption method */
  encryption?: string;
}

/**
 * Document metadata for raw JSON uploads (no base64 wrapping).
 * The `data` field contains structured JSON directly instead of base64-encoded content.
 */
export interface DocumentMetadata {
  /** Structured JSON document data (not base64-encoded) */
  data: Record<string, unknown>;
  /**
   * SHA-256 of the canonical JSON of `data` (sorted keys, no spaces,
   * non-ASCII characters escaped as \uXXXX, as Python's
   * json.dumps(sort_keys=True, separators=(',', ':')) with ensure_ascii), since
   * #114. The SDK 0.6.x form, SHA-256 of JSON.stringify(data), is still accepted.
   */
  content_hash: string;
  /** Postage stamp ID used for upload */
  stamp_id: string;
  /** Optional provenance standard identifier */
  provenance_standard?: string;
  /** Optional encryption method */
  encryption?: string;
}

/**
 * Notary signature attached to a signed document
 */
export interface NotarySignature {
  /** Signature type; the gateway notary uses 'notary' */
  type: string;
  /** Signer's Ethereum address */
  signer: string;
  /** ISO 8601 timestamp of when the signature was created */
  timestamp: string;
  /** SHA256 hash of the data that was signed */
  data_hash: string;
  /** The actual signature */
  signature: string;
  /** Fields that were included in the hash */
  hashed_fields: string[];
  /** Format of the signed message */
  signed_message_format: string;
}

/**
 * A document that has been signed by the notary
 */
export interface SignedDocument {
  /** The provenance metadata */
  metadata: ProvenanceMetadata;
  /** Array of notary signatures */
  signatures: NotarySignature[];
}

/**
 * What a paid request cost, as far as the SDK can tell (#111). Present on a
 * result only when the request carried a payment the gateway accepted.
 */
export interface PaymentReceipt {
  /**
   * Settlement transaction, from the gateway's receipt headers. Absent when the
   * gateway did not send one (e.g. a browser, when CORS hides the headers), or
   * sent one that is not `0x` and 64 hex characters (#216).
   */
  transaction?: string;
  /**
   * Network the payment was made on: the receipt's, else the one signed for.
   * Always the x402 v1 name ('base-sepolia', 'base', or `payment.v1Network`),
   * whichever x402 version paid (#159); CAIP-2 with x402 v1's removal (#210).
   */
  network?: string;
  /** Paying address, from the gateway's receipt; absent when it is not an address (#216) */
  payer?: string;
  /**
   * Amount the SDK signed, in the token's smallest unit (integer string, e.g.
   * '10000' = 0.01 USDC). Taken from the approved payment requirement: x402 v1
   * `maxAmountRequired`, v2 `amount`.
   */
  amount?: string;
  /** `amount` in tokens, with the policy's decimals (e.g. '0.01') */
  amountDecimal?: string;
  /** Token contract the amount is in */
  asset?: string;
  /**
   * The gateway replayed the first result for this Idempotency-Key
   * (`Idempotent-Replayed: true`, readable in Node, not in browsers). The
   * charge is the first attempt's (`transaction`); `amount` describes this
   * retry's signed authorization, which the gateway did not settle.
   */
  replayed?: true;
}

/**
 * Result of an upload operation
 */
export interface UploadResult {
  /** Swarm reference hash */
  reference: string;
  /** The provenance metadata that was uploaded */
  metadata: ProvenanceMetadata;
  /** The upload's payment, when it was paid (x402 mode) */
  payment?: PaymentReceipt;
  /** The pool stamp's payment, when `upload()` acquired the stamp and paid for it */
  stampPayment?: PaymentReceipt;
  /** When the stamp runs out (ISO 8601, UTC; the gateway's estimate), if known */
  expiresAt?: string;
}

/**
 * Result of a raw document upload operation
 */
export interface DocumentUploadResult {
  /** Swarm reference hash */
  reference: string;
  /** The document metadata that was uploaded (data is raw JSON, not base64) */
  metadata: DocumentMetadata;
  /** The upload's payment, when it was paid (x402 mode) */
  payment?: PaymentReceipt;
  /** The pool stamp's payment, when `upload()` acquired the stamp and paid for it */
  stampPayment?: PaymentReceipt;
  /** When the stamp runs out (ISO 8601, UTC; the gateway's estimate), if known */
  expiresAt?: string;
}

/**
 * The two record formats the gateway stores (#241).
 * - `'base64'`: `data` is a base64 string, `content_hash` is SHA-256 of the
 *   decoded bytes (`upload()` default).
 * - `'raw'`: `data` is a JSON value, `content_hash` is SHA-256 of its canonical
 *   JSON (`upload(content, { raw: true })`). A raw document may be a JSON
 *   string: string `data` is raw only when its hash is not that of the
 *   base64-decoded bytes but that of the string as a JSON value.
 */
export type RecordFormat = 'base64' | 'raw';

/**
 * Result of downloading a raw JSON document
 */
export interface DocumentDownloadResult {
  /**
   * The record's `data` value: the structured JSON document for a raw record,
   * the base64 string as stored for a base64 record (#241)
   */
  document: Record<string, unknown>;
  /** The document metadata from the gateway */
  metadata: DocumentMetadata;
  /** The format of the record, detected from the record itself (#241) */
  format: RecordFormat;
  /** Base64 records only: the decoded original file content (#241) */
  file?: Uint8Array;
  /**
   * True only if at least one signature cryptographically verifies against the
   * expected notary over this exact data; other signatures (e.g. an uploader's
   * own) are not covered, see `verification.results`. False if none does.
   * Undefined if the document has no signatures or with `verify: false`: check
   * `verified === true`.
   */
  verified?: boolean;
  /** Details of the signature check, when one ran */
  verification?: SignatureVerification;
  /** Notary signatures if present */
  signatures?: NotarySignature[];
}

/**
 * Result of a download operation
 */
export interface DownloadResult {
  /**
   * Decoded original file content. For a raw record, the UTF-8 bytes of the
   * JSON text that `content_hash` covers, so SHA-256 of `file` is
   * `metadata.content_hash` for both formats (#241)
   */
  file: Uint8Array;
  /**
   * The provenance metadata from the document: ProvenanceMetadata for a
   * base64 record, DocumentMetadata for a raw record (check `format`)
   */
  metadata: ProvenanceMetadata | DocumentMetadata;
  /** The format of the record, detected from the record itself (#241) */
  format: RecordFormat;
  /** Raw records only: the record's `data` value, the JSON document (#241) */
  document?: unknown;
  /**
   * True only if at least one signature cryptographically verifies against the
   * expected notary over this exact data; other signatures (e.g. an uploader's
   * own) are not covered, see `verification.results`. False if none does.
   * Undefined if the document has no signatures or with `verify: false`: check
   * `verified === true`.
   */
  verified?: boolean;
  /** Details of the signature check, when one ran */
  verification?: SignatureVerification;
  /** Notary signatures if present */
  signatures?: NotarySignature[];
}

/**
 * Notary service information
 */
export interface NotaryInfo {
  /** Whether notary service is enabled on the gateway */
  enabled: boolean;
  /** Whether notary service is available and configured */
  available: boolean;
  /** Notary signer's Ethereum address (if available) */
  address?: string;
  /** Optional status message */
  message?: string;
}

/**
 * Stamp pool status information
 */
export interface PoolStatus {
  /** Whether the stamp pool is enabled */
  enabled: boolean;
  /** Available stamps by depth (count per depth) */
  available: Record<string, number>;
  /** Reserve configuration by depth */
  reserve: Record<string, number>;
  /** Total number of stamps across all depths */
  totalStamps: number;
  /** Whether any depth is below its reserve threshold */
  lowReserveWarning: boolean;
}

/**
 * Result of acquiring a stamp from the pool
 */
export interface AcquiredStamp {
  /** The stamp batch ID */
  batchId: string;
  /** Stamp depth */
  depth: number;
  /** Size name (small, medium, large) */
  sizeName: string;
  /** Whether a larger stamp was used as fallback */
  fallbackUsed: boolean;
  /** The acquisition's payment, when it was paid (x402 mode) */
  payment?: PaymentReceipt;
  /** When the stamp runs out (ISO 8601, UTC; the gateway's estimate), if known */
  expiresAt?: string;
}

/**
 * Query for `ProvenanceClient.pricing()`. Every field is optional; the gateway
 * applies its own defaults and validation (422 for out-of-range values).
 */
export interface PricingOptions {
  /** Stamp size preset, as in the purchase and pool-acquire bodies */
  size?: 'small' | 'medium' | 'large';
  /** Stamp depth (16-32), as in the request bodies */
  depth?: number;
  /** Stamp duration in hours (at least 24), as in the purchase body */
  durationHours?: number;
  /**
   * Size of the upload request body in bytes: the file plus a few hundred bytes
   * of multipart overhead (gateway default: 4096)
   */
  uploadBytes?: number;
  /** Bandwidth credit top-up in MB (at least 1) */
  mb?: number;
}

/** The price of one paid operation, as the gateway's 402 would ask for it */
export interface PriceQuote {
  /** HTTP method of the priced request (e.g. 'POST') */
  method: string;
  /** Path of the priced request (e.g. '/api/v1/data/') */
  path: string;
  /** Price in US dollars */
  priceUsd: number;
  /**
   * Amount the 402 would ask for, in the asset's smallest unit (integer string;
   * USDC has 6 decimals). The gateway's `amount`, else its deprecated
   * `max_amount_required` (x402 v2 names the field `amount`).
   */
  amount: string;
  /**
   * The same value as `amount`.
   * @deprecated Use `amount`. x402 v2 has no `maxAmountRequired`; this field is
   * removed with x402 v1 in the next major release (#210).
   */
  maxAmountRequired: string;
  /** Description of the operation */
  description: string;
}

/**
 * Price list from `GET /api/v1/pricing`. Quotes follow the current chain price,
 * so treat them as current, not guaranteed. When x402 is off on the gateway,
 * only `x402Enabled: false` and an empty `quotes` are returned.
 */
export interface Pricing {
  /** Whether the gateway charges with x402 at all */
  x402Enabled: boolean;
  /** Currency of the quotes (e.g. 'USDC') */
  currency?: string;
  /** Network the gateway is paid on, as its 402 names it */
  network?: string;
  /** Token contract the gateway is paid in */
  asset?: string;
  /** Address the gateway is paid to; can seed `payment.payTo` */
  payTo?: string;
  /** Smallest charge per request, in US dollars */
  minPriceUsd?: number;
  /** Free tier availability and the header that requests it */
  freeTier?: { enabled: boolean; header: string };
  /** Quotes per operation; only operations enabled on the gateway are listed */
  quotes: {
    /** POST /api/v1/stamps/ */
    stampPurchase?: PriceQuote;
    /** POST /api/v1/pool/acquire (only when the stamp pool is enabled) */
    poolAcquire?: PriceQuote;
    /** POST /api/v1/data/ */
    dataUpload?: PriceQuote;
    /** POST /api/v1/chunks/credit (only when chunk uploads are enabled) */
    bandwidthCredit?: PriceQuote;
  };
}

/**
 * Gateway API response types (internal use)
 */
export interface GatewayHealthResponse {
  status: string;
}

export interface GatewayUploadResponse {
  reference: string;
  expires_at?: string | null;
}

export interface GatewayDownloadResponse {
  metadata: ProvenanceMetadata;
  signatures?: NotarySignature[];
}

export interface GatewayNotaryInfoResponse {
  enabled: boolean;
  available: boolean;
  address?: string;
  message?: string;
}

export interface GatewayPoolStatusResponse {
  enabled: boolean;
  reserve_config: Record<string, number>;
  current_levels: Record<string, number>;
  available_stamps: Record<string, string[]>;
  total_stamps: number;
  /** Absent is read as false (#199) */
  low_reserve_warning?: boolean;
  last_check: string;
  next_check: string;
  errors: string[];
}

export interface GatewayAcquireStampResponse {
  batch_id: string;
  depth: number;
  size_name: string;
  /** Absent is read as false (#199) */
  fallback_used?: boolean;
  expires_at?: string | null;
}

export interface GatewayPriceQuote {
  method: string;
  path: string;
  price_usd: number;
  /** Added by the gateway with x402 v2 (swarm_connect#602) */
  amount?: string | null;
  /** Deprecated by the gateway in favour of `amount` */
  max_amount_required?: string | null;
  description: string;
}

export interface GatewayPricingResponse {
  x402_enabled: boolean;
  currency?: string;
  network?: string;
  asset?: string;
  pay_to?: string;
  min_price_usd?: number;
  free_tier?: { enabled: boolean; header: string };
  quotes?: {
    stamp_purchase?: GatewayPriceQuote;
    pool_acquire?: GatewayPriceQuote;
    data_upload?: GatewayPriceQuote;
    bandwidth_credit?: GatewayPriceQuote;
  };
}

export interface GatewayErrorResponse {
  code?: string;
  /** Top-level message of the gateway's error envelope */
  message?: string;
  /** FastAPI detail — string, object with message, or validation error array */
  detail?:
    | string
    | { message?: string; error?: string; detail?: unknown; suggestion?: string; code?: string }
    | Array<{ msg: string; loc?: unknown[] }>;
}
