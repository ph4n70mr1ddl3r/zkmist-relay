// Proof-file validation — mirrors the zkmist CLI's `validate_proof_file_common`
// (https://github.com/ph4n70mr1ddl3r/zkmist, cli/src/commands.rs) exactly:
// the relay accepts the same JSON file `zkmist prove` emits.

import { getAddress } from 'viem';
import {
  AIRDROP_ADDRESS,
  BN254_FQ,
  CHAIN_ID,
  CLAIM_AMOUNT_WEI,
  PROOF_FORMAT_VERSION,
  PROOF_MIN_BYTES,
  PROOF_MAX_BYTES,
  PROOF_EXPECTED_BYTES,
} from './constants.js';

const strip0x = (s) => s.trim().replace(/^0x/i, ''); // the CLI ignores surrounding spaces too
const isPureHex = (s) => /^[0-9a-fA-F]*$/.test(s);

/**
 * Truncate client-supplied values echoed inside error strings — request bodies
 * can be 64KB and errors are returned to the client AND written to logs, so a
 * huge field (e.g. a 60KB `contractAddress`) must never be echoed verbatim.
 */
const echo = (v, max = 48) => {
  // Never String() an object: JSON can shadow its toString, or nest too deep.
  const s = v !== null && typeof v === 'object' ? (Array.isArray(v) ? '[array]' : '[object]') : String(v);
  return s.length > max ? `${s.slice(0, max)}… (+${s.length - max} more chars)` : s;
};

const PLACEHOLDER_ADDRESSES = new Set([
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
]);

/**
 * Validate a proof JSON (parsed object) and normalize it for submission.
 * Returns { ok: true, claim, warnings } or { ok: false, errors }.
 *
 * claim = {
 *   proofHex:      '0x…'  (raw Halo2-KZG proof bytes)
 *   nullifier:     '0x…'  (32 bytes, lowercase hex, 0 < n < BN254 f_q)
 *   recipient:     '0x…'  (EIP-55 checksummed)
 *   proofBytes:    number
 *   claimAmountWei string
 * }
 */
export function validateProofFile(body) {
  const errors = [];

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: ['body must be a JSON object — the proof file emitted by `zkmist prove`'] };
  }

  // ── chain + format (mirror CLI) ────────────────────────────────────────
  if (body.chainId !== CHAIN_ID) {
    errors.push(`proof chain ID (${echo(body.chainId)}) doesn't match expected Base ${CHAIN_ID}`);
  }
  if (body.proofFormatVersion !== PROOF_FORMAT_VERSION) {
    errors.push(
      `proof format version ${echo(body.proofFormatVersion)} doesn't match expected ${PROOF_FORMAT_VERSION} — regenerate the proof with the current zkmist CLI`
    );
  }

  // ── proof bytes ────────────────────────────────────────────────────────
  let proofHex = null;
  let proofBytes = 0;
  const warnings = [];
  {
    const raw = typeof body.proof === 'string' ? strip0x(body.proof) : '';
    if (!raw || !isPureHex(raw)) {
      errors.push('invalid proof hex');
    } else if (raw.length % 2 !== 0) {
      errors.push('invalid proof hex: odd length');
    } else {
      proofBytes = raw.length / 2;
      if (proofBytes < PROOF_MIN_BYTES || proofBytes > PROOF_MAX_BYTES) {
        errors.push(
          `proof length ${proofBytes} bytes is outside expected range [${PROOF_MIN_BYTES}, ${PROOF_MAX_BYTES}] — the proof may be corrupted or generated with wrong parameters`
        );
      } else {
        if (proofBytes !== PROOF_EXPECTED_BYTES) {
          warnings.push(`proof length ${proofBytes} bytes differs from the expected ${PROOF_EXPECTED_BYTES} (accepted; bounds are loose by design, mirroring the CLI)`);
        }
        proofHex = '0x' + raw.toLowerCase();
      }
    }
  }

  // ── pinned airdrop contract (mirror CLI) ───────────────────────────────
  {
    const addr = typeof body.contractAddress === 'string' ? strip0x(body.contractAddress).toLowerCase() : '';
    const pinned = strip0x(AIRDROP_ADDRESS).toLowerCase();
    if (PLACEHOLDER_ADDRESSES.has('0x' + addr)) {
      errors.push('proof file contains a placeholder contract address — the proof was not generated for the live deployment');
    } else if (addr !== pinned) {
      errors.push(
        `proof file's contract address (0x${echo(addr)}) does not match the pinned ZKMAirdrop (${AIRDROP_ADDRESS}) — proof was generated for a different deployment`
      );
    }
  }

  // ── nullifier: 32B, nonzero, < BN254 f_q (mirror CLI) ──────────────────
  let nullifier = null;
  {
    const raw = typeof body.nullifier === 'string' ? strip0x(body.nullifier) : '';
    if (raw.length !== 64 || !isPureHex(raw)) {
      errors.push(`invalid nullifier: expected 32 bytes of hex, got ${raw.length} chars`);
    } else {
      const n = BigInt('0x' + raw);
      if (n === 0n) errors.push('invalid nullifier: zero nullifier is rejected on-chain');
      else if (n >= BN254_FQ) errors.push('invalid nullifier: nullifier is >= BN254 scalar field order f_q');
      else nullifier = '0x' + raw.toLowerCase();
    }
  }

  // ── recipient: 20B, nonzero, checksummed (mirror CLI) ──────────────────
  let recipient = null;
  {
    const raw = typeof body.recipient === 'string' ? strip0x(body.recipient) : '';
    if (raw.length !== 40 || !isPureHex(raw)) {
      errors.push(`invalid recipient: expected 20 bytes of hex, got ${raw.length} chars`);
    } else {
      try {
        const checksummed = getAddress('0x' + raw);
        if (checksummed === getAddress('0x0000000000000000000000000000000000000000')) {
          errors.push('invalid recipient: recipient cannot be the zero address');
        } else {
          recipient = checksummed;
        }
      } catch {
        errors.push('invalid recipient: not a valid Ethereum address');
      }
    }
  }

  // ── claim amount (optional field; must be exact if present) ────────────
  {
    const amt = body.claimAmount;
    if (amt !== undefined && amt !== null && amt !== '') {
      if (typeof amt !== 'string' || !/^\d+$/.test(amt)) {
        errors.push('claimAmount must be a decimal string in wei (e.g. "10000000000000000000000")');
      } else if (BigInt(amt) !== CLAIM_AMOUNT_WEI) {
        errors.push(`claimAmount ${echo(amt)} does not match the fixed on-chain claim amount ${CLAIM_AMOUNT_WEI} (10,000 ZKM)`);
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    claim: {
      proofHex,
      nullifier,
      recipient,
      proofBytes,
      claimAmountWei: CLAIM_AMOUNT_WEI.toString(),
    },
    warnings,
  };
}
