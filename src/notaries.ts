/**
 * Notary addresses of the Datafund provenance gateways, as each gateway
 * publishes them at GET /api/v1/notary/info (checked 2026-12-14):
 *
 * - production, https://provenance-gateway.datafund.io (the SDK default)
 * - staging, https://provenance-gateway.dev.datafund.io
 *
 * Used only to explain a signature by the other gateway's notary (#269). They
 * are never trusted on their own: the expected signer is still
 * `notaryAddress` or the address of the gateway the record is read from.
 */
export type KnownNotary = 'production' | 'staging';

const KNOWN_NOTARIES: ReadonlyArray<{ name: KnownNotary; address: string }> = [
  { name: 'production', address: '0x085656cBb5548B07295d2FeBD2fFCEe596c3c63A' },
  { name: 'staging', address: '0x54e5e8477D2352dFBCab55B0306bA77038074670' },
];

/** The known Datafund notary at `address` (compared case-insensitively), if any. */
export function knownNotary(address: string): KnownNotary | undefined {
  const lower = address.toLowerCase();
  return KNOWN_NOTARIES.find((notary) => notary.address.toLowerCase() === lower)?.name;
}
