import { describe, it, expect } from 'vitest';
import { knownNotary } from '../../src/notaries.js';

// The addresses each gateway reports at GET /api/v1/notary/info (#269)
const PRODUCTION = '0x085656cBb5548B07295d2FeBD2fFCEe596c3c63A'; // https://provenance-gateway.datafund.io
const STAGING = '0x54e5e8477D2352dFBCab55B0306bA77038074670'; // https://provenance-gateway.dev.datafund.io

const upperHex = (address: string) => `0x${address.slice(2).toUpperCase()}`;

describe('knownNotary() (#269)', () => {
  it('names the production and staging gateway notaries in any letter case', () => {
    for (const form of [PRODUCTION, PRODUCTION.toLowerCase(), upperHex(PRODUCTION)]) {
      expect(knownNotary(form)).toBe('production');
    }
    for (const form of [STAGING, STAGING.toLowerCase(), upperHex(STAGING)]) {
      expect(knownNotary(form)).toBe('staging');
    }
  });

  it('returns undefined for any other address', () => {
    expect(knownNotary('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')).toBeUndefined();
    expect(knownNotary('0x0000000000000000000000000000000000000000')).toBeUndefined();
    expect(knownNotary('')).toBeUndefined();
  });
});
