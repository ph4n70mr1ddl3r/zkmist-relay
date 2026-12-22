// Unit tests for proof validation + claim calldata encoding.
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, getFunctionSelector } from 'viem';

import { validateProofFile } from '../src/proof.js';
import { CLAIM_ABI, CLAIM_SELECTOR, AIRDROP_ADDRESS, BN254_FQ, CLAIM_AMOUNT_WEI } from '../src/constants.js';

const VALID = {
  version: 2,
  proofFormatVersion: 2,
  proof: '0x' + 'ab'.repeat(1376), // expected mainnet proof size
  journal: '',
  nullifier: '0x' + '00'.repeat(31) + '01',
  recipient: '0x1111111111111111111111111111111111111111',
  claimAmount: CLAIM_AMOUNT_WEI.toString(),
  contractAddress: AIRDROP_ADDRESS.toLowerCase(),
  chainId: 8453,
};

const claimSelector = (args) =>
  encodeFunctionData({ abi: CLAIM_ABI, functionName: 'claim', args }).slice(0, 10);

test('claim(bytes,bytes32,address) selector matches cast sig output', () => {
  assert.equal(getFunctionSelector('claim(bytes,bytes32,address)'), CLAIM_SELECTOR);
  assert.equal(claimSelector(['0xab', '0x' + '00'.repeat(32), '0x' + '11'.repeat(20)]), '0x49ea6e7d');
});

test('claim calldata layout: selector ++ offset ++ nullifier ++ recipient ++ len ++ proof', () => {
  const proof = '0x' + 'cd'.repeat(8);
  const nullifier = '0x' + '02'.repeat(32);
  const recipient = '0x' + '33'.repeat(20);
  const data = encodeFunctionData({ abi: CLAIM_ABI, functionName: 'claim', args: [proof, nullifier, recipient] });
  assert.equal(data.slice(0, 10), '0x49ea6e7d');
  const words = data.slice(10).match(/.{64}/g);
  assert.equal(words[0], '0'.repeat(62) + '60'); // bytes offset = 0x60
  assert.equal(words[1], nullifier.slice(2)); // nullifier word
  assert.equal(words[2], '0'.repeat(24) + recipient.slice(2)); // address padded
  assert.equal(words[3], '0'.repeat(62) + '08'); // bytes length = 8
  assert.equal(words[4], 'cd'.repeat(8) + '0'.repeat(48)); // proof bytes + padding
});

test('valid proof file passes and is normalized', () => {
  const v = validateProofFile(VALID);
  assert.equal(v.ok, true);
  assert.equal(v.claim.proofHex, '0x' + 'ab'.repeat(1376));
  assert.equal(v.claim.nullifier, '0x' + '00'.repeat(31) + '01');
  assert.equal(v.claim.recipient, '0x1111111111111111111111111111111111111111');
  assert.equal(v.claim.proofBytes, 1376);
});

test('accepts missing optional fields (journal) and mixed-case contract address', () => {
  const v = validateProofFile({ ...VALID, journal: undefined, contractAddress: AIRDROP_ADDRESS });
  assert.equal(v.ok, true);
});

test('rejects wrong chain id', () => {
  const v = validateProofFile({ ...VALID, chainId: 1 });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('chain ID')));
});

test('rejects wrong proof format version', () => {
  const v = validateProofFile({ ...VALID, proofFormatVersion: 1 });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('format version')));
});

test('rejects proof bytes outside [500, 4000]', () => {
  const short = validateProofFile({ ...VALID, proof: '0x' + 'ab'.repeat(499) });
  assert.equal(short.ok, false);
  assert.ok(short.errors.some((e) => e.includes('outside expected range')));
  const long = validateProofFile({ ...VALID, proof: '0x' + 'ab'.repeat(4001) });
  assert.equal(long.ok, false);
  const okOdd = validateProofFile({ ...VALID, proof: 'ab'.repeat(600) }); // no 0x prefix, 600B
  assert.equal(okOdd.ok, true);
});

test('rejects non-hex or odd-length proof', () => {
  assert.equal(validateProofFile({ ...VALID, proof: '0xZZ' }).ok, false);
  assert.equal(validateProofFile({ ...VALID, proof: '0xabc' }).ok, false);
  assert.equal(validateProofFile({ ...VALID, proof: 42 }).ok, false);
});

test('rejects placeholder and mismatched contract addresses', () => {
  const dead = validateProofFile({ ...VALID, contractAddress: '0x000000000000000000000000000000000000dEAD' });
  assert.equal(dead.ok, false);
  const other = validateProofFile({ ...VALID, contractAddress: '0x2222222222222222222222222222222222222222' });
  assert.equal(other.ok, false);
  assert.ok(other.errors[0].includes('different deployment'));
});

test('rejects zero nullifier and nullifier >= BN254 f_q', () => {
  const zero = validateProofFile({ ...VALID, nullifier: '0x' + '00'.repeat(32) });
  assert.equal(zero.ok, false);
  assert.ok(zero.errors[0].includes('zero nullifier'));
  const atFq = validateProofFile({ ...VALID, nullifier: BN254_FQ.toString(16).padStart(64, '0') });
  assert.equal(atFq.ok, false);
  const justUnder = validateProofFile({ ...VALID, nullifier: (BN254_FQ - 1n).toString(16).padStart(64, '0') });
  assert.equal(justUnder.ok, true);
});

test('rejects malformed nullifier lengths', () => {
  assert.equal(validateProofFile({ ...VALID, nullifier: '0x1234' }).ok, false);
  assert.equal(validateProofFile({ ...VALID, nullifier: '0x' + 'zz'.repeat(32) }).ok, false);
});

test('rejects zero recipient and malformed recipients', () => {
  const zero = validateProofFile({ ...VALID, recipient: '0x0000000000000000000000000000000000000000' });
  assert.equal(zero.ok, false);
  assert.ok(zero.errors[0].includes('zero address'));
  assert.equal(validateProofFile({ ...VALID, recipient: '0x1234' }).ok, false);
  // checksummed variants accepted
  const cs = validateProofFile({ ...VALID, recipient: '0x1111111111111111111111111111111111111111' });
  assert.equal(cs.ok, true);
});

test('rejects wrong claimAmount', () => {
  const v = validateProofFile({ ...VALID, claimAmount: '1000' });
  assert.equal(v.ok, false);
  assert.ok(v.errors[0].includes('claimAmount'));
  const numeric = validateProofFile({ ...VALID, claimAmount: 1e22 });
  assert.equal(numeric.ok, false);
  assert.equal(validateProofFile({ ...VALID, claimAmount: '0' }).ok, false);
});

test('rejects non-object bodies', () => {
  assert.equal(validateProofFile(null).ok, false);
  assert.equal(validateProofFile('proof').ok, false);
  assert.equal(validateProofFile([VALID]).ok, false);
});

test('error strings never echo unbounded client input (bodies can be 64KB)', () => {
  const huge = 'a'.repeat(60_000);
  const digits = '9'.repeat(60_000);
  const v = validateProofFile({
    ...VALID,
    chainId: huge,
    proofFormatVersion: huge,
    contractAddress: huge,
    claimAmount: digits,
  });
  assert.equal(v.ok, false);
  assert.ok(v.errors.length >= 4);
  for (const e of v.errors) {
    // Bounded boilerplate (pinned address + hint text) is ~240 chars; the
    // invariant is that huge client input is truncated, never echoed verbatim.
    assert.ok(e.length < 300, `error echo must be truncated, got ${e.length} chars`);
  }
});

test('all validation errors are collected at once', () => {
  const v = validateProofFile({ ...VALID, chainId: 1, proofFormatVersion: 1, nullifier: '0x' + '00'.repeat(32) });
  assert.equal(v.ok, false);
  assert.ok(v.errors.length >= 3);
});

test('objects in scalar fields are a validation error, not a crash', () => {
  const deep = JSON.parse('['.repeat(30_000) + ']'.repeat(30_000));
  for (const chainId of [{ toString: 1, valueOf: 1 }, deep, null]) {
    const v = validateProofFile({ chainId, proofFormatVersion: chainId });
    assert.equal(v.ok, false);
    assert.ok(v.errors.join().length < 2_000);
  }
});

test('spaces around hex values are ignored, like in the CLI', () => {
  const pad = (v) => ` ${v}\n`;
  const v = validateProofFile({
    ...VALID,
    proof: pad(VALID.proof), nullifier: pad(VALID.nullifier), recipient: pad(VALID.recipient), contractAddress: pad(VALID.contractAddress),
  });
  assert.equal(v.ok, true, v.errors?.join());
  assert.deepEqual(v.claim, validateProofFile(VALID).claim);
});
