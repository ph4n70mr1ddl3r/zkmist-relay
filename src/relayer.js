// Relayer engine: sequential, nonce-safe claim submission queue.
//
// Safety properties:
// - A claim's recipient/nullifier are bound inside the Halo2 proof, so the
//   relay can never redirect funds — it can only choose WHEN (and whether)
//   to broadcast.
// - Every submission is gas-simulated before signing; invalid proofs are
//   rejected for free. If the chain can't be read, nothing is broadcast.
// - Strictly sequential txs with explicit nonces => no nonce collisions.
// - The signed tx and its hash are on disk BEFORE it is sent, so a timeout or
//   crash mid-send never loses track of a tx that may have landed.
// - One claim never has live txs at two nonces (see openNonce), so at most
//   one of its txs can ever be mined.
// - Stuck txs are replaced via same-nonce fee escalation (max 3 bumps).
// - Balance guard: the relay refuses to queue when donations run dry and
//   flags itself as needing donations instead of silently failing.

import { encodeFunctionData, formatEther, formatGwei, keccak256, parseEther, parseGwei } from 'viem';
import { randomUUID } from 'node:crypto';
import { AIRDROP_ADDRESS, AIRDROP_VIEW_ABI, CHAIN_ID, CLAIM_ABI } from './constants.js';
import { log, oneLine } from './util.js';

const MAX_FEE_ESCALATIONS = 3;
const RECEIPT_TIMEOUT_MS = 45_000;
const GAS_MIN = 400_000n;
const GAS_MAX = 1_500_000n;
const RESERVE_WEI = parseEther('0.00005');
const MAX_PERSISTED_RECORDS = 1000;

const KNOWN_REVERTS = [
  ['Invalid proof', 'invalid proof — the on-chain Halo2Verifier rejected it'],
  ['Already claimed', 'nullifier has already been claimed'],
  ['Claim period ended', 'claim period has ended'],
  ['Claim cap reached', 'claim cap reached'],
  ['Nullifier out of field', 'nullifier out of BN254 field'],
  ['Recipient cannot be zero', 'recipient cannot be the zero address'],
];

/**
 * Human-readable reason if the node executed the call and it failed (revert,
 * out of gas, bad opcode); null for anything else, i.e. an RPC problem.
 */
function revertReason(e) {
  const s = `${e?.shortMessage ?? ''} ${e?.message ?? ''} ${e?.cause?.message ?? ''}`;
  for (const [needle, msg] of KNOWN_REVERTS) {
    if (s.includes(needle)) return msg;
  }
  return /revert|gas required exceeds allowance|out of gas|invalid opcode/i.test(s) ? 'simulation reverted: ' + oneLine(s).slice(0, 220) : null;
}

/**
 * Classify a sendRawTransaction error:
 *   'known'    — the node already has this exact tx; same as success
 *   'rejected' — the node answered and refused it; it is not in the mempool
 *   'maybe'    — timeout, HTTP or internal error; the tx may have been accepted
 */
function sendOutcome(e) {
  for (let c = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.name !== 'RpcRequestError') continue;
    if (/already known|already imported|known transaction/i.test(c.details ?? '')) return 'known';
    // -32603 internal / -32005 limit: often a proxy speaking, not the node.
    return c.code === -32603 || c.code === -32005 ? 'maybe' : 'rejected';
  }
  return 'maybe';
}

const TERMINAL_STATES = new Set(['mined', 'failed', 'unknown']);

const RPC_RETRY_ATTEMPTS = 3;
const RPC_RETRY_DELAY_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry a READ-ONLY RPC call a few times: a transient blip (load-balancer
 * hiccup, provider rate limit, reconnect) must not permanently fail an
 * otherwise-validated claim. Idempotent reads only — never sendTransaction.
 * Throws a descriptive error once all attempts are exhausted. An error that
 * `isFinal` accepts is a real answer, not a blip: rethrown as is, at once.
 */
async function rpcRetry(fn, label, isFinal = () => false) {
  let lastErr;
  for (let attempt = 1; attempt <= RPC_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (isFinal(e)) throw e;
      lastErr = e;
      if (attempt < RPC_RETRY_ATTEMPTS) await sleep(RPC_RETRY_DELAY_MS);
    }
  }
  throw new Error(
    `transient RPC failure (${label}) after ${RPC_RETRY_ATTEMPTS} attempts: ` +
      oneLine(lastErr?.shortMessage ?? lastErr?.message)
  );
}

export class Relayer {
  /**
   * @param {object} opts
   * @param {import('viem').PublicClient} opts.publicClient
   * @param {import('viem').WalletClient|null} opts.walletClient null in dry-run
   * @param {import('viem').LocalAccount|null} opts.account
   * @param {object} opts.config
   * @param {import('./store.js').JsonStore} opts.store { submissions: [] }
   */
  constructor({ publicClient, walletClient, account, config, store }) {
    this.publicClient = publicClient;
    this.walletClient = walletClient;
    this.account = account;
    this.config = config;
    this.store = store;

    /** @type {Map<string, object>} id -> record (JSON-safe values) */
    this.records = new Map();
    /** @type {Map<string, string>} nullifier -> id */
    this.byNullifier = new Map();
    /** @type {string[]} FIFO of record ids */
    this.queue = [];
    this.busy = false;
    this.gasSpentWei = 0n;
    this.cachedBalanceWei = 0n;

    if (!Array.isArray(this.store.data.submissions)) this.store.data.submissions = [];
    this.#load();
  }

  #load() {
    for (const rec of this.store.data.submissions) {
      if (!rec || typeof rec.id !== 'string' || typeof rec.nullifier !== 'string') continue;
      this.records.set(rec.id, rec);
      // Ledgers from older versions have no openNonce: an interrupted or
      // unresolved tx may still land at the nonce it was sent with.
      if (rec.openNonce === undefined) {
        rec.openNonce = rec.state === 'pending' || rec.state === 'unknown' ? (rec.nonce ?? null) : null;
      }
      // Records are oldest-first. The newest attempt owns the nullifier, unless
      // an earlier one is live or mined — a stale failure must never hide it.
      const bound = this.records.get(this.byNullifier.get(rec.nullifier));
      const holds = (r) => r.state === 'queued' || r.state === 'pending' || r.state === 'mined';
      if (!bound || holds(rec) || !holds(bound)) this.byNullifier.set(rec.nullifier, rec.id);
    }
    // Lifetime gas accounting: a running total persisted in the store, so
    // pruning terminal records or restarting never loses spent-gas history.
    // Mined and on-chain-reverted txs both burn real gas — totals include both.
    const stored = this.store.data.totalGasSpentWei;
    if (typeof stored === 'string' && /^\d+$/.test(stored)) {
      this.gasSpentWei = BigInt(stored);
    } else {
      // Legacy ledger without a lifetime total: seed it once from per-record
      // gas (best available estimate) and persist the migration immediately
      // so the first prune can't drop history.
      let seed = 0n;
      for (const rec of this.store.data.submissions) {
        if (rec?.gasUsed != null && rec?.effectiveGasPriceWei != null) {
          seed += BigInt(rec.gasUsed) * BigInt(rec.effectiveGasPriceWei);
        }
      }
      this.gasSpentWei = seed;
      this.store.data.totalGasSpentWei = seed.toString();
      this.store.scheduleSave?.();
    }
    log('info', 'relayer state loaded', {
      records: this.records.size,
      gasSpentEth: Number(formatEther(this.gasSpentWei)),
    });
  }

  /** Boot recovery: re-queue unfinished work; resolve interrupted pending txs. */
  start() {
    if (this.config.dryRun) return;
    const interrupted = [];
    for (const rec of this.records.values()) {
      if (rec.state === 'queued') {
        this.queue.push(rec.id);
      } else if (rec.state === 'pending') {
        if (rec.txHash) {
          interrupted.push(rec);
        } else {
          rec.state = 'queued';
          this.queue.push(rec.id);
        }
      }
    }
    // Recovery holds the queue: until an interrupted tx is back in the mempool
    // the node could hand its nonce to the next claim.
    if (interrupted.length > 0) {
      this.busy = true;
      void (async () => {
        for (const rec of interrupted) await this.#recoverPending(rec);
        this.busy = false;
        this.#kick();
      })();
    }
    this.#kick();
    // The INITIAL balance refresh is awaited by server.js before it starts
    // listening, so the circuit breaker never sees a spurious zero balance.
    setInterval(() => void this.refreshBalance(), 15_000).unref?.();
    log('info', 'relayer started', { requeued: this.queue.length });
  }

  #recoverPending = async (rec) => {
    log('info', 'recovering pending tx from previous run', { id: rec.id, txHash: rec.txHash });
    // The process may have died between saving the signed tx and sending it.
    // Re-sending the identical tx is idempotent; do it only if the claim is
    // still verifiably open, so it cannot burn gas on a revert.
    if (rec.rawTx) {
      try {
        const [open, claimed] = await Promise.all([
          this.#readAirdrop('isClaimWindowOpen'),
          this.#readAirdrop('isClaimed', [rec.nullifier]),
        ]);
        if (open === true && claimed === false) {
          await this.walletClient.sendRawTransaction({ serializedTransaction: rec.rawTx });
        }
      } catch (e) {
        log('info', 're-send of interrupted tx not accepted (normal if it already landed)', {
          id: rec.id,
          error: oneLine(e.shortMessage ?? e.message),
        });
      }
    }
    try {
      const receipt = await this.publicClient.waitForTransactionReceipt({
        hash: rec.txHash,
        timeout: 60_000,
        pollingInterval: 1_000,
      });
      this.#finalize(rec, receipt);
    } catch {
      rec.state = 'unknown';
      rec.rawTx = null;
      rec.error =
        'relay restarted while the tx was pending and it never confirmed — it may still land; check the nullifier on-chain (isClaimed) before retrying';
      this.#save();
    }
  };

  #readAirdrop(functionName, args) {
    return this.publicClient.readContract({
      address: AIRDROP_ADDRESS,
      abi: AIRDROP_VIEW_ABI,
      functionName,
      ...(args ? { args } : {}),
    });
  }

  async refreshBalance() {
    if (!this.account) return;
    try {
      this.cachedBalanceWei = await this.publicClient.getBalance({ address: this.account.address });
    } catch (e) {
      log('warn', 'balance refresh failed', { error: oneLine(e.message) });
    }
  }

  getBalanceWei() {
    return this.cachedBalanceWei;
  }

  needsDonations() {
    return !this.config.dryRun && this.cachedBalanceWei < this.config.minRelayBalanceWei;
  }

  // ── simulation (used by the HTTP layer and dry-run) ─────────────────────

  /** Build claim calldata from a validated claim. */
  encodeClaim(claim) {
    return encodeFunctionData({
      abi: CLAIM_ABI,
      functionName: 'claim',
      args: [claim.proofHex, claim.nullifier, claim.recipient],
    });
  }

  async #currentFees() {
    try {
      const f = await this.publicClient.estimateFeesPerGas({ type: 'eip1559' });
      if (f?.maxFeePerGas) {
        return {
          maxFeePerGas: f.maxFeePerGas,
          maxPriorityFeePerGas:
            f.maxPriorityFeePerGas > 0n ? f.maxPriorityFeePerGas : parseGwei('0.005'),
        };
      }
    } catch {
      /* fall through to block-based estimate */
    }
    const block = await rpcRetry(() => this.publicClient.getBlock({ blockTag: 'latest' }), 'fee estimation');
    const base = block.baseFeePerGas ?? parseGwei('0.05');
    const prio = parseGwei('0.005');
    return { maxFeePerGas: base * 2n + prio, maxPriorityFeePerGas: prio };
  }

  #bumpFees(fees, attempt) {
    const scale = 10n + 3n * BigInt(attempt); // 1.0x, 1.3x, 1.6x, 1.9x
    return {
      maxFeePerGas: (fees.maxFeePerGas * scale) / 10n,
      maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * scale) / 10n,
    };
  }

  /**
   * Simulate a claim: gas estimation IS the simulation (estimate reverts iff
   * the claim would revert on-chain). Free for the relay and the claimant.
   * Throws if the RPC could not answer — that says nothing about the proof.
   * @returns {{ ok: true, calldata, gasEstimate: bigint, fees } | { ok: false, calldata, reason }}
   */
  async simulate(claim) {
    const calldata = this.encodeClaim(claim);
    const fees = await this.#currentFees();
    const opts = {
      to: AIRDROP_ADDRESS,
      data: calldata,
      ...(this.account ? { account: this.account.address } : {}),
    };
    try {
      const gasEstimate = await this.publicClient.estimateGas(opts);
      return { ok: true, calldata, gasEstimate, fees };
    } catch (e) {
      const reason = revertReason(e);
      if (!reason) throw e;
      return { ok: false, calldata, reason };
    }
  }

  // ── queue ────────────────────────────────────────────────────────────────

  /**
   * Enqueue a validated claim for free submission. Dedup must be handled by
   * the caller. Returns the record.
   *
   * Throws (err.code === 'DUPLICATE_IN_FLIGHT') if a live (queued/pending)
   * record for this nullifier already exists. This is the last-line guard
   * against the concurrent-POST race: two requests with the same proof can
   * both pass the caller's findByNullifier check before either enqueues
   * (awaits separate the check from the enqueue). Without this guard both
   * records would be broadcast and the loser would revert on-chain,
   * burning relay gas. enqueue() is synchronous, so this check is atomic.
   *
   * A failed/unknown record is replaced. Its openNonce carries over, so the
   * new attempt replaces any tx that could still land instead of joining it.
   */
  enqueue(claim, calldata, sim) {
    const prev = this.findByNullifier(claim.nullifier);
    if (prev && (prev.state === 'queued' || prev.state === 'pending')) {
      const err = new Error('nullifier already queued/pending');
      err.code = 'DUPLICATE_IN_FLIGHT';
      err.existingId = prev.id;
      err.existingState = prev.state;
      throw err;
    }
    const rec = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      state: 'queued',
      nullifier: claim.nullifier,
      recipient: claim.recipient,
      proofBytes: claim.proofBytes,
      calldata,
      gasEstimate: sim.gasEstimate.toString(),
      attempts: 0,
      txHash: null,
      nonce: null,
      // Nonce at which a tx for this claim may still land; null if none can.
      openNonce: prev?.openNonce ?? null,
      rawTx: null, // signed tx, kept only while pending (crash recovery)
      blockNumber: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      error: null,
      minedAt: null,
      needsDonations: false,
    };
    this.records.set(rec.id, rec);
    this.byNullifier.set(rec.nullifier, rec.id);
    this.queue.push(rec.id);
    this.#save();
    this.#kick();
    log('info', 'claim queued', {
      id: rec.id,
      nullifier: rec.nullifier,
      recipient: rec.recipient,
      queueDepth: this.queue.length,
    });
    return rec;
  }

  getRecord(id) {
    return this.records.get(id) ?? null;
  }

  findByNullifier(nullifier) {
    const id = this.byNullifier.get(nullifier);
    return id ? this.records.get(id) : null;
  }

  /**
   * Point a dead (failed/unknown) record at its replacement so claimants
   * polling the ORIGINAL statusUrl learn the claim moved to a new submission
   * instead of staring at a stale failure forever.
   */
  markSuperseded(oldId, newId) {
    if (oldId === newId) return;
    const old = this.records.get(oldId);
    if (old) {
      old.supersededBy = newId;
      this.#save();
    }
  }

  #kick() {
    if (this.busy) return;
    const id = this.queue.shift();
    if (!id) return;
    this.busy = true;
    this.#process(id)
      .catch((e) => {
        const rec = this.records.get(id);
        if (rec && !TERMINAL_STATES.has(rec.state)) {
          rec.state = 'failed';
          rec.rawTx = null;
          rec.error = 'internal relay error: ' + oneLine(e.message);
          this.#save();
        }
        log('error', 'claim processing crashed', { id, error: oneLine(e.message) });
      })
      .finally(() => {
        this.busy = false;
        this.#kick();
      });
  }

  async #process(id) {
    const rec = this.records.get(id);
    if (!rec || rec.state !== 'queued') return;

    // If an earlier attempt's tx may still land, find out whether its nonce is
    // spent. Unspent: reuse it, so the two txs exclude each other. Spent: that
    // tx is settled, and the isClaimed read below — which MUST come after this
    // one — tells whether it was the claim.
    let nonce = null;
    if (rec.openNonce != null) {
      let mined;
      try {
        mined = await rpcRetry(
          () => this.publicClient.getTransactionCount({ address: this.account.address, blockTag: 'latest' }),
          'nonce lookup',
        );
      } catch (e) {
        return this.#failTransient(rec, e, 'nonce lookup');
      }
      if (Number(mined) > Number(rec.openNonce)) rec.openNonce = null;
      else nonce = Number(rec.openNonce);
    }
    const reusingNonce = nonce !== null;

    // Re-check chain state after any queue wait. Every check from here to the
    // broadcast must succeed: an RPC outage fails the claim via #failTransient
    // and nothing is sent on unverified grounds.
    let open, claimed;
    try {
      open = await rpcRetry(() => this.#readAirdrop('isClaimWindowOpen'), 'claim window check');
      claimed = await rpcRetry(() => this.#readAirdrop('isClaimed', [rec.nullifier]), 'nullifier check');
    } catch (e) {
      return this.#failTransient(rec, e, 'claim state check');
    }
    if (claimed) {
      rec.state = 'failed';
      rec.error = 'nullifier has already been claimed on-chain';
      this.#save();
      return;
    }
    if (!open) {
      rec.state = 'failed';
      rec.error = 'claim window closed (deadline passed or cap reached)';
      this.#save();
      return;
    }

    let fees0;
    try {
      fees0 = await this.#currentFees();
    } catch (e) {
      return this.#failTransient(rec, e, 'fee estimation');
    }
    let gas;
    try {
      const est = await rpcRetry(
        () =>
          this.publicClient.estimateGas({
            account: this.account.address,
            to: AIRDROP_ADDRESS,
            data: rec.calldata,
          }),
        'claim simulation',
        (e) => revertReason(e) !== null,
      );
      gas = (est * 13n) / 10n;
    } catch (e) {
      const reason = revertReason(e);
      if (!reason) return this.#failTransient(rec, e, 'claim simulation');
      rec.state = 'failed';
      rec.error = reason;
      this.#save();
      log('warn', 'claim rejected by simulation', { id: rec.id, reason });
      return;
    }
    if (gas < GAS_MIN) gas = GAS_MIN;
    if (gas > GAS_MAX) gas = GAS_MAX;

    let balance;
    try {
      balance = await rpcRetry(
        () => this.publicClient.getBalance({ address: this.account.address }),
        'balance lookup',
      );
    } catch (e) {
      return this.#failTransient(rec, e, 'balance lookup');
    }
    this.cachedBalanceWei = balance;
    const worstCost = gas * this.#bumpFees(fees0, MAX_FEE_ESCALATIONS).maxFeePerGas;
    if (balance < worstCost + RESERVE_WEI) {
      rec.state = 'failed';
      rec.error = 'relay is out of gas — this claim was NOT submitted; donations welcome';
      rec.needsDonations = true;
      this.#save();
      log('warn', 'relay out of gas — claim not submitted', { id: rec.id, balanceWei: balance.toString() });
      return;
    }

    // Send + escalate. The nonce is fetched once: every attempt shares it.
    if (nonce === null) {
      try {
        nonce = Number(
          await rpcRetry(
            () => this.publicClient.getTransactionCount({ address: this.account.address, blockTag: 'pending' }),
            'nonce lookup',
          )
        );
      } catch (e) {
        return this.#failTransient(rec, e, 'nonce lookup');
      }
    }
    for (let attempt = 0; attempt <= MAX_FEE_ESCALATIONS; attempt++) {
      const fees = this.#bumpFees(fees0, attempt);
      const rawTx = await this.account.signTransaction({
        type: 'eip1559',
        chainId: CHAIN_ID,
        to: AIRDROP_ADDRESS,
        data: rec.calldata,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        nonce,
      });
      const hash = keccak256(rawTx);
      const before = { txHash: rec.txHash, rawTx: rec.rawTx, attempts: rec.attempts };

      rec.state = 'pending';
      rec.txHash = hash;
      rec.rawTx = rawTx;
      rec.nonce = String(nonce);
      rec.openNonce = String(nonce);
      rec.attempts = attempt + 1;
      this.#save(true); // MUST be on disk before the tx can reach the network

      try {
        await this.walletClient.sendRawTransaction({ serializedTransaction: rawTx });
      } catch (e) {
        const outcome = sendOutcome(e);
        const error = oneLine(e.shortMessage ?? e.message);
        if (outcome === 'rejected') {
          Object.assign(rec, before); // this tx does not exist on the network
          if (attempt === 0 && !reusingNonce) {
            rec.state = 'failed';
            rec.nonce = null;
            rec.openNonce = null;
            rec.error = 'broadcast failed: ' + error;
            this.#save(true);
            log('error', 'broadcast failed', { id: rec.id, error: oneLine(e.message) });
            return;
          }
          this.#save(true);
          log('warn', 'replacement tx rejected — trying again', { id: rec.id, attempt, error: oneLine(e.message) });
          continue;
        }
        if (outcome === 'maybe') {
          log('warn', 'broadcast outcome unclear — waiting for the tx as if it was sent', {
            id: rec.id,
            txHash: hash,
            error,
          });
        }
      }

      log('info', 'claim tx broadcast', {
        id: rec.id,
        txHash: hash,
        attempt: attempt + 1,
        maxFeePerGasGwei: formatGwei(fees.maxFeePerGas),
      });

      try {
        const receipt = await this.publicClient.waitForTransactionReceipt({
          hash,
          timeout: RECEIPT_TIMEOUT_MS,
          pollingInterval: 1_000,
        });
        this.#finalize(rec, receipt);
        return;
      } catch {
        // The watched hash didn't confirm in time — but an earlier same-nonce
        // tx may have landed instead. Check the chain before paying to bump.
        let claimedAnyway = false;
        try {
          claimedAnyway = await this.#readAirdrop('isClaimed', [rec.nullifier]);
        } catch { /* RPC hiccup — assume not claimed, keep escalating */ }
        if (claimedAnyway === true) {
          rec.state = 'unknown';
          rec.rawTx = null;
          rec.error =
            'nullifier is now claimed on-chain, but which tx confirmed is ambiguous (same-nonce replacements raced, or the claim landed via another route) — look up this nonce on basescan';
          this.#save();
          log('info', 'nullifier claimed while waiting — stopped escalating', {
            id: rec.id,
            nonce,
            nullifier: rec.nullifier,
          });
          return;
        }
        if (attempt < MAX_FEE_ESCALATIONS) {
          log('warn', 'tx not confirmed in time — escalating fees', { id: rec.id, txHash: hash });
          continue;
        }
        rec.state = 'unknown';
        rec.rawTx = null;
        rec.error =
          'tx not confirmed after fee escalations — it may still land; check the nullifier on-chain (isClaimed) before retrying';
        this.#save();
        log('warn', 'claim ended unknown after escalations', { id: rec.id, txHash: hash });
        return;
      }
    }

    // Loop exhausted without a terminal state (e.g. every fee-bump replacement
    // was rejected because the original tx already mined). Never leave a
    // record stuck in 'pending' — recovery only runs at boot.
    if (!TERMINAL_STATES.has(rec.state)) {
      rec.state = 'unknown';
      rec.rawTx = null;
      rec.error =
        'fee-bump replacements were rejected after the receipt wait — the original tx may still have landed; check the nullifier on-chain (isClaimed) before retrying';
      this.#save();
      log('warn', 'escalation loop exhausted with non-terminal state', {
        id: rec.id,
        txHash: rec.txHash,
      });
    }
  }

  /**
   * All RPC retries exhausted for a read-only pre-broadcast step: fail the
   * claim WITHOUT broadcasting. No gas is spent, the claim stays
   * resubmittable, and the claimant gets an actionable message instead of an
   * opaque internal error.
   */
  #failTransient(rec, e, label) {
    rec.state = 'failed';
    rec.error =
      'relay RPC temporarily unavailable (' +
      label +
      ') — the claim was NOT submitted and no gas was spent; please resubmit shortly';
    this.#save();
    log('warn', 'claim failed on persistent RPC errors (nothing broadcast)', {
      id: rec.id,
      phase: label,
      error: oneLine(e.message),
    });
  }

  #finalize(rec, receipt) {
    rec.blockNumber = receipt.blockNumber ? receipt.blockNumber.toString() : null;
    rec.gasUsed = receipt.gasUsed ? receipt.gasUsed.toString() : null;
    rec.effectiveGasPriceWei = receipt.effectiveGasPrice ? receipt.effectiveGasPrice.toString() : null;
    rec.txHash = receipt.transactionHash;
    rec.rawTx = null;
    rec.openNonce = null; // the nonce is spent
    // Mined and reverted receipts both burn real gas — account for both and
    // advance the persisted lifetime total (survives pruning and restarts).
    this.gasSpentWei += BigInt(rec.gasUsed ?? 0) * BigInt(rec.effectiveGasPriceWei ?? 0);
    this.store.data.totalGasSpentWei = this.gasSpentWei.toString();
    if (receipt.status === 'success') {
      rec.state = 'mined';
      rec.minedAt = new Date().toISOString();
      rec.error = null;
      log('info', 'claim mined ✅ 10,000 ZKM minted', {
        id: rec.id,
        txHash: rec.txHash,
        recipient: rec.recipient,
        gasUsed: rec.gasUsed,
        gasEth: formatEther(BigInt(rec.gasUsed ?? 0) * BigInt(rec.effectiveGasPriceWei ?? 0)),
      });
    } else {
      rec.state = 'failed';
      rec.error =
        'transaction reverted on-chain — most likely a claim race (nullifier claimed via another route) or the window/cap changed between simulation and mining; gas was burned';
      log('error', 'claim tx reverted on-chain (gas burned)', { id: rec.id, txHash: rec.txHash });
    }
    this.#save(true); // terminal state — persist synchronously
    this.#prune();
  }

  #prune() {
    if (this.records.size <= MAX_PERSISTED_RECORDS) return;
    for (const [id, rec] of this.records) {
      if (this.records.size <= MAX_PERSISTED_RECORDS) break;
      if (TERMINAL_STATES.has(rec.state)) {
        if (this.byNullifier.get(rec.nullifier) === id) this.byNullifier.delete(rec.nullifier);
        this.records.delete(id);
      }
    }
  }

  #save(immediate = false) {
    this.store.data.submissions = [...this.records.values()].slice(-MAX_PERSISTED_RECORDS);
    if (immediate) {
      // Crash-safety: broadcast state (txHash/nonce) and terminal states must
      // hit disk synchronously — the 200ms debounce leaves a window where a
      // crash would lose the txHash and cause a duplicate broadcast on restart.
      this.store.scheduleSave();
      this.store.flush();
    } else {
      this.store.scheduleSave();
    }
  }

  stats() {
    const byState = { queued: 0, pending: 0, mined: 0, failed: 0, unknown: 0 };
    for (const rec of this.records.values()) byState[rec.state] = (byState[rec.state] ?? 0) + 1;
    return {
      ...byState,
      queueDepth: this.queue.length,
      gasSpentWei: this.gasSpentWei.toString(),
      gasSpentEth: Number(formatEther(this.gasSpentWei)),
      totalTracked: this.records.size,
    };
  }
}
