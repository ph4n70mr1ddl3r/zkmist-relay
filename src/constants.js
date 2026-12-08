// ZKMist relay — pinned mainnet constants.
// Sources: zkmist repo `cli/src/constants.rs` + `.mainnet-addresses.txt`
// (https://github.com/ph4n70mr1ddl3r/zkmist) and DEPLOYMENT_RECORD.md.
// The contracts are immutable — these values are pinned forever.

import { getAddress } from 'viem';

/** Base mainnet chain ID. */
export const CHAIN_ID = 8453;
export const CHAIN_NAME = 'Base';

/** ZKMAirdrop — claim(bytes,bytes32,address); immutable, no owner/pause/upgrade. */
export const AIRDROP_ADDRESS = getAddress('0x4c750652c84ce52215c093bd693f63defdbae14a');

/** ZKMToken (ZKM) — ERC20 minted 10,000/claim. */
export const ZKM_TOKEN_ADDRESS = getAddress('0xdd602129a871558d83c2517dc0e891db8f7efe0e');

/** axiom Halo2-KZG verifier (embeds the VK). */
export const VERIFIER_ADDRESS = getAddress('0x748a45244865a393f8b6300a3d1c7c15fb7b786c');

/** Poseidon Merkle root over the 64,116,228 eligible addresses. */
export const MERKLE_ROOT = '0x00cf0fa589ba3f949eec2774dca17df0c00a99497b31d70b76767d4dba38c0ba';

/** BN254 scalar field order f_q — nullifiers must be strictly less than this. */
export const BN254_FQ =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** Proof file format version produced by `zkmist prove` (schema v2, Halo2-KZG). */
export const PROOF_FORMAT_VERSION = 2;

/** Proof byte-length sanity bounds (mirrors the CLI; expected is 1376). */
export const PROOF_MIN_BYTES = 500;
export const PROOF_MAX_BYTES = 4000;
export const PROOF_EXPECTED_BYTES = 1376;

/** Claim economics (immutable on-chain). */
export const CLAIM_AMOUNT_WEI = 10_000n * 10n ** 18n; // 10,000 ZKM
export const MAX_CLAIMS = 1_000_000n;
export const CLAIM_DEADLINE_TS = 1_798_761_600n; // 2027-01-01 00:00:00 UTC

/** claim(bytes,bytes32,address) selector, cross-checked against cast sig. */
export const CLAIM_SELECTOR = '0x49ea6e7d';

export const CLAIM_ABI = [
  {
    type: 'function',
    name: 'claim',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'proof', type: 'bytes' },
      { name: 'nullifier', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
    ],
    outputs: [],
  },
];

export const AIRDROP_VIEW_ABI = [
  {
    type: 'function',
    name: 'isClaimed',
    stateMutability: 'view',
    inputs: [{ name: 'nullifier', type: 'bytes32' }],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function',
    name: 'isClaimWindowOpen',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function',
    name: 'totalClaims',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'merkleRoot',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'claimsRemaining',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
];

export const BASESCAN_TX_URL = 'https://basescan.org/tx/';
export const BASESCAN_ADDR_URL = 'https://basescan.org/address/';
