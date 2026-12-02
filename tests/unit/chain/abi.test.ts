import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DATA_PROVENANCE_ABI } from '../../../src/chain/abi.js';

interface AbiParam {
  type: string;
  indexed?: boolean;
  components?: readonly AbiParam[];
}

interface AbiEntry {
  type: string;
  name?: string;
  inputs?: readonly AbiParam[];
  outputs?: readonly AbiParam[];
  stateMutability?: string;
}

// The contract's published ABI: dist/abis/DataProvenance.json of the
// ConsentsBasedDataProvenance repository (commit 66e96f4), copied unchanged.
// Replace the fixture when the contract changes; this test then names what
// src/chain/abi.ts is missing.
const PUBLISHED_ABI = JSON.parse(
  readFileSync(new URL('../../fixtures/chain/DataProvenance.json', import.meta.url), 'utf8'),
) as AbiEntry[];

/** A parameter's type, with tuples spelled out */
function paramType(param: AbiParam): string {
  if (!param.components) return param.type;
  return `(${param.components.map(paramType).join(',')})${param.type.slice('tuple'.length)}`;
}

/** Sorted signatures: name, input types, and for a function its mutability and output types */
function signatures(abi: readonly AbiEntry[], type: 'function' | 'event'): string[] {
  return abi
    .filter((entry) => entry.type === type)
    .map((entry) => {
      const inputs = (entry.inputs ?? []).map((input) => paramType(input) + (input.indexed ? ' indexed' : ''));
      const signature = `${entry.name ?? ''}(${inputs.join(',')})`;
      if (type === 'event') return signature;
      return `${signature} ${entry.stateMutability ?? ''} returns (${(entry.outputs ?? []).map(paramType).join(',')})`;
    })
    .sort();
}

describe('DATA_PROVENANCE_ABI matches the contract\'s published ABI', () => {
  it('has the same functions (name, inputs, mutability, outputs)', () => {
    const published = signatures(PUBLISHED_ABI, 'function');
    expect(published.length).toBeGreaterThan(0);
    expect(signatures(DATA_PROVENANCE_ABI, 'function')).toEqual(published);
  });

  it('has the same events (name, inputs, indexed flags)', () => {
    const published = signatures(PUBLISHED_ABI, 'event');
    expect(published.length).toBeGreaterThan(0);
    expect(signatures(DATA_PROVENANCE_ABI, 'event')).toEqual(published);
  });
});
