// Relayer engine: sequential, nonce-safe claim submission queue.
//
// Safety properties:
// - A claim's recipient/nullifier are bound inside the Halo2 proof, so the
//   relay can never redirect funds — it can only choose WHEN (and whether)
//   to broadcast.
// - Every submission is gas-simulated before signing; invalid proofs are
//   rejected for free. If the chain can't be read, nothing is broadcast: the
//   claim stays queued and is tried again (see #hold).
// - Strictly sequential txs with explicit nonces => no nonce collisions.
// - The signed tx and its hash are on disk BEFORE it is sent, so a timeout or
//   crash mid-send never loses track of a tx that may have landed. If that
//   write fails, the tx is not sent.
// - One claim never has live txs at two nonces (see openNonce), so at most
//   one of its txs can ever be mined.
// - Stuck txs are replaced via same-nonce fee escalation (max 3 bumps), which
//   follows the current network price. The fee never climbs further than that: a
//   tx that already pays enough is re-sent as it is (see #covers). A tx that is
//   still stuck after that is re-priced before any later claim is sent behind it
//   (see #unblock), or, if no claim comes in, whenever the queue is idle (see
//   retryStuck).
// - A mined claim is re-checked once it is a few blocks deep; if a reorg removed
//   its tx, the claim is open again (see #confirmMined).
// - Nonces belong to a wallet: after a key rotation, those of the old one are
//   never reused (see #isOurs).
// - Balance guard: the relay refuses to queue when donations run dry and
//   flags itself as needing donations instead of silently failing.

import { encodeFunctionData, formatEther, formatGwei, keccak256, parseEther, parseGwei } from 'viem';
import { randomUUID } from 'node:crypto';
import { AIRDROP_ADDRESS, AIRDROP_VIEW_ABI, CHAIN_ID, CLAIM_ABI } from './constants.js';
import { log, oneLine } from './util.js';

const MAX_FEE_ESCALATIONS = 3;
const RECEIPT_TIMEOUT_MS = 45_000;
const RECEIPT_POLL_MS = 1_000;
const RECONCILE_INTERVAL_MS = 30_000;
const SPENT_CONFIRM_MS = 20_000;
// How long our own mined nonce outranks the RPC's answer. Long enough for a
// lagging node to catch up; bounded, so a reorg can't leave a nonce gap forever.
const NONCE_FLOOR_MS = 60_000;
// A mined claim is final once its receipt still exists this many blocks AND this
// much time later. Blocks alone say little (Base went from 2s to 0.2s blocks);
// time alone would pass even while the chain stands still.
const CLAIM_CONFIRMATIONS = 10n;
const CLAIM_CONFIRM_MS = 20_000;
// How long that receipt must stay missing before a reorg is blamed, not a lagging node.
const REORG_CONFIRM_MS = 60_000;
// RPC outage: pause before the next queued claim is tried, and how long one claim
// may keep failing that way before it is given up.
const OUTAGE_PAUSE_MS = 5_000;
const OUTAGE_GIVE_UP_MS = 6 * 60 * 60_000;
// Idle retries of a stuck claim: pause after the first one, doubled up to the
// maximum. Each retry may raise the fee, so they must not follow each other closely.
const STUCK_RETRY_MS = 5 * 60_000;
const STUCK_RETRY_MAX_MS = 60 * 60_000;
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

// The nonce is spent. Not a plain refusal: if a proxy on the way to the sequencer
// sent the tx twice, it can be this very tx that spent it.
const NONCE_SPENT = /nonce (is )?too low/i;
// What nodes say when they refuse a tx for good.
const REFUSALS = new RegExp(
  [
    'nonce (is )?too high',
    'underpriced',
    'insufficient funds',
    'intrinsic gas',
    'floor data gas',
    'gas limit',
    'less than block base fee',
    'priority fee per gas higher than max fee',
    'exceeds the configured cap',
    'txpool is full',
    'oversized data',
    'invalid (sender|signature|chain id|transaction)',
    'transaction type not supported',
  ].join('|'),
  'i',
);
// Parse error, invalid request, unknown method, invalid params: never processed.
const REFUSAL_CODES = new Set([-32700, -32600, -32601, -32602]);

/**
 * Classify a sendRawTransaction error:
 *   'known'    — the node already has this exact tx; same as success
 *   'spent'    — its nonce is used up, by this tx or by another one
 *   'rejected' — the node refused it for a known reason; it is not in the mempool
 *   'maybe'    — anything else; the tx may have been accepted. That includes
 *                error answers: Base nodes forward txs to the sequencer and pass
 *                on a failure of that call (e.g. a timeout) like any refusal.
 */
function sendOutcome(e) {
  for (let c = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.name !== 'RpcRequestError') continue;
    if (/already known|already imported|known transaction/i.test(c.details ?? '')) return 'known';
    if (NONCE_SPENT.test(c.details ?? '')) return 'spent';
    return REFUSAL_CODES.has(c.code) || REFUSALS.test(c.details ?? '') ? 'rejected' : 'maybe';
  }
  return 'maybe';
}

/** Error text including the node's own reason, which viem keeps in `details`. */
function rpcReason(e) {
  const short = oneLine(e?.shortMessage ?? e?.message);
  const details = oneLine(e?.details).slice(0, 200);
  return details && !short.includes(details) ? `${short} (${details})` : short;
}

/** Fees as stored in a record (decimal strings) → bigints. */
function parseFees(f) {
  if (!f) return null;
  return {
    maxFeePerGas: BigInt(f.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(f.maxPriorityFeePerGas),
    gas: f.gas ? BigInt(f.gas) : null, // gas limit of that tx; missing in older ledgers
  };
}

/** The RPC could not answer a read that must succeed before a claim is sent. */
class RpcOutage extends Error {
  constructor(label, cause) {
    super(oneLine(cause?.message), { cause });
    this.label = label;
  }
}

const TERMINAL_STATES = new Set(['mined', 'failed', 'unknown']);

const RPC_RETRY_ATTEMPTS = 3;
const RPC_RETRY_DELAY_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Relayer {
  /**
   * @param {object} opts
   * @param {import('viem').PublicClient} opts.publicClient
   * @param {import('viem').WalletClient|null} opts.walletClient null in dry-run
   * @param {import('viem').LocalAccount|null} opts.account
   * @param {object} opts.config
   * @param {import('./store.js').JsonStore} opts.store { submissions: [] }
   * @param {number} [opts.receiptTimeoutMs] wait per broadcast before bumping fees
   * @param {number} [opts.spentConfirmMs] how long a spent nonce must stay unexplained
   * @param {number} [opts.confirmMs] how long ago a claim must have been mined to be final
   * @param {number} [opts.reorgConfirmMs] how long a mined claim's receipt must stay missing
   * @param {number} [opts.outagePauseMs] pause of the queue after an RPC outage hit a claim
   * @param {number} [opts.outageGiveUpMs] how long an outage may hold a claim before it fails
   * @param {number} [opts.stuckRetryMs] pause after the first idle retry of a stuck claim
   * @param {number} [opts.rpcRetryDelayMs] pause between attempts of a failed RPC read
   */
  constructor({
    publicClient,
    walletClient,
    account,
    config,
    store,
    receiptTimeoutMs = RECEIPT_TIMEOUT_MS,
    spentConfirmMs = SPENT_CONFIRM_MS,
    confirmMs = CLAIM_CONFIRM_MS,
    reorgConfirmMs = REORG_CONFIRM_MS,
    outagePauseMs = OUTAGE_PAUSE_MS,
    outageGiveUpMs = OUTAGE_GIVE_UP_MS,
    stuckRetryMs = STUCK_RETRY_MS,
    rpcRetryDelayMs = RPC_RETRY_DELAY_MS,
  }) {
    this.publicClient = publicClient;
    this.walletClient = walletClient;
    this.account = account;
    this.config = config;
    this.store = store;
    this.receiptTimeoutMs = receiptTimeoutMs;
    this.spentConfirmMs = spentConfirmMs;
    this.confirmMs = confirmMs;
    this.reorgConfirmMs = reorgConfirmMs;
    this.outagePauseMs = outagePauseMs;
    this.outageGiveUpMs = outageGiveUpMs;
    this.stuckRetryMs = stuckRetryMs;
    this.rpcRetryDelayMs = rpcRetryDelayMs;
    this.stuckRetry = { at: 0, pause: stuckRetryMs }; // earliest next idle retry (see retryStuck)

    /** @type {Map<string, object>} id -> record (JSON-safe values) */
    this.records = new Map();
    /** @type {Map<string, string>} nullifier -> id */
    this.byNullifier = new Map();
    /** @type {string[]} FIFO of record ids */
    this.queue = [];
    this.busy = false;
    this.gasSpentWei = 0n;
    this.cachedBalanceWei = 0n;
    this.balanceKnown = false; // no successful balance read yet
    this.reconciling = false;
    /** @type {Map<string, number>} id -> when reconcile first saw its nonce spent */
    this.spentSeen = new Map();
    /** @type {Map<string, number>} id -> when reconcile first saw it claimed while its own tx was not mined */
    this.claimedSeen = new Map();
    /** @type {Map<string, number>} id -> when the receipt of a mined claim was first found missing */
    this.missingSince = new Map();
    this.closedSince = null; // when reconcile first saw the claim window closed
    this.lastSentAt = 0; // highest sentAt given out (see #sendStamp)
    this.nonceFloor = { nonce: 0, at: 0 }; // first nonce known to be unspent (see #noteSpent)

    if (!Array.isArray(this.store.data.submissions)) this.store.data.submissions = [];
    this.#load();
  }

  #load() {
    for (const rec of this.store.data.submissions) {
      if (!rec || typeof rec.id !== 'string' || typeof rec.nullifier !== 'string') continue;
      this.records.set(rec.id, rec);
      this.lastSentAt = Math.max(this.lastSentAt, rec.sentAt ?? 0);
      // Ledgers from older versions have no openNonce: an interrupted or
      // unresolved tx may still land at the nonce it was sent with.
      if (rec.openNonce === undefined) {
        rec.openNonce = rec.state === 'pending' || rec.state === 'unknown' ? (rec.nonce ?? null) : null;
      }
      if (!Array.isArray(rec.txHashes)) rec.txHashes = rec.txHash ? [rec.txHash] : [];
      rec.txHashes = [...new Set(rec.txHashes)]; // older versions listed a re-sent tx again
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
          seed += BigInt(rec.gasUsed) * BigInt(rec.effectiveGasPriceWei) + BigInt(rec.l1FeeWei ?? 0);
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
    this.#save(); // drops proof data that older versions kept (see #save)
    const interrupted = [];
    for (const rec of this.records.values()) {
      if (rec.state === 'queued') {
        rec.heldSince = null; // time the relay was not running is not an outage (see #hold)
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
    setInterval(() => void this.reconcileAll().then(() => this.retryStuck()), RECONCILE_INTERVAL_MS).unref?.();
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
    const receipt = await this.#waitForReceipt(rec);
    if (receipt) this.#finalize(rec, receipt);
    else this.#markUnknown(rec, 'relay restarted while the tx was pending and it has not confirmed yet');
  };

  /**
   * Receipt of whichever tx sent for this claim was mined, or null if none is.
   * Same-nonce replacements exclude each other, so there is at most one.
   * Throws if the RPC failed to answer and no receipt was found.
   */
  async #findReceipt(rec) {
    let rpcError = null;
    for (const hash of [...rec.txHashes].reverse()) {
      try {
        const receipt = await this.publicClient.getTransactionReceipt({ hash });
        if (receipt) return receipt;
      } catch (e) {
        if (e?.name !== 'TransactionReceiptNotFoundError') rpcError = e;
      }
    }
    if (rpcError) throw rpcError;
    return null;
  }

  /** Poll for a receipt until the timeout; RPC errors just mean "ask again". */
  async #waitForReceipt(rec) {
    const deadline = Date.now() + this.receiptTimeoutMs;
    for (;;) {
      const receipt = await this.#findReceipt(rec).catch(() => null);
      if (receipt) return receipt;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await sleep(Math.min(RECEIPT_POLL_MS, left));
    }
  }

  #markUnknown(rec, why) {
    rec.state = 'unknown';
    rec.rawTx = null;
    rec.error = why + ' — it may still land; the relay keeps checking and will update this status';
    this.#save();
    log('warn', 'claim outcome unknown for now', { id: rec.id, txHash: rec.txHash, why });
  }

  /** True while a tx sent for this settled claim could still turn out mined. */
  #isUnresolved(rec) {
    return (
      (rec.state === 'unknown' || rec.state === 'failed') &&
      rec.txHashes.length > 0 &&
      (rec.state === 'unknown' || rec.openNonce != null) &&
      this.byNullifier.get(rec.nullifier) === rec.id // superseded: its replacement carries the txs
    );
  }

  /**
   * True if a tx of this claim may still sit at its nonce and hold up later ones:
   * an unresolved claim, or its resubmission waiting further back in the queue.
   */
  #isStuck(rec) {
    return (
      rec.openNonce != null &&
      this.#isOurs(rec) &&
      (this.#isUnresolved(rec) || (rec.state === 'queued' && rec.txHashes.length > 0))
    );
  }

  /**
   * True if the claim's txs were sent from the current wallet. Ledgers from
   * older versions don't name the sender; the wallet is assumed unchanged.
   */
  #isOurs(rec) {
    return !rec.sender || rec.sender === this.account?.address;
  }

  /** Settle claims whose tx outcome was not known when the relay stopped waiting. */
  async reconcileAll() {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      for (const rec of [...this.records.values()]) {
        if (this.#isUnresolved(rec)) await this.reconcile(rec);
      }
      await this.#confirmMined();
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * Submit stuck claims again while the queue is idle. Their tx may never have
   * reached the network (outage or crash at the moment of sending), and with no
   * later claim to trigger #unblock, nothing else would ever send it.
   */
  async retryStuck() {
    if (this.busy) return; // not busy also means the queue is empty
    if (![...this.records.values()].some((r) => this.#isStuck(r))) {
      this.stuckRetry = { at: 0, pause: this.stuckRetryMs };
      return;
    }
    if (Date.now() < this.stuckRetry.at) return;
    this.busy = true; // new claims wait, as they would behind any other claim
    try {
      await this.#unblock();
      const { pause } = this.stuckRetry;
      this.stuckRetry = { at: Date.now() + pause, pause: Math.min(pause * 2, STUCK_RETRY_MAX_MS) };
    } catch (e) {
      // RPC outage: nothing was sent, so the next round may try again at once.
      log('debug', 'retry of stuck claims postponed', { error: oneLine(e.shortMessage ?? e.message) });
    } finally {
      this.busy = false;
      this.#kick();
    }
  }

  /** Finalize mined claims that are deep enough; reopen those a reorg removed. */
  async #confirmMined() {
    const due = [...this.records.values()].filter((r) => r.state === 'mined' && r.confirmed === false);
    if (due.length === 0) return;
    try {
      const head = await this.publicClient.getBlockNumber();
      for (const rec of due) {
        if (head < BigInt(rec.blockNumber ?? 0) + CLAIM_CONFIRMATIONS) continue;
        if (Date.now() - Date.parse(rec.minedAt) < this.confirmMs) continue;
        const receipt = await this.#findReceipt(rec);
        if (receipt) {
          this.missingSince.delete(rec.id);
          if (receipt.status === 'success' && String(receipt.blockNumber) === rec.blockNumber) {
            rec.confirmed = true;
            this.#save();
          } else {
            // A reorg moved it to another block, possibly with another outcome.
            this.#unsettle(rec);
            this.#finalize(rec, receipt);
          }
          continue;
        }
        if (!this.missingSince.has(rec.id)) this.missingSince.set(rec.id, Date.now());
        if (Date.now() - this.missingSince.get(rec.id) < this.reorgConfirmMs) continue;
        const claimed = await this.#readAirdrop('isClaimed', [rec.nullifier]);
        this.missingSince.delete(rec.id);
        if (claimed) {
          rec.confirmed = true; // the claim stands, so there is nothing to redo
          this.#save();
        } else {
          this.#unsettle(rec);
          this.nonceFloor = { nonce: 0, at: 0 }; // what we saw mined no longer is
          this.#markUnknown(rec, 'a chain reorganization removed the mined tx');
        }
      }
    } catch (e) {
      log('debug', 'confirmation of mined claims postponed', { error: oneLine(e.shortMessage ?? e.message) });
    }
  }

  /** Undo #finalize for a claim whose block is no longer on the chain. */
  #unsettle(rec) {
    this.gasSpentWei -= this.#gasCost(rec);
    this.store.data.totalGasSpentWei = this.gasSpentWei.toString();
    if (rec.askedRecipient) rec.recipient = rec.askedRecipient;
    Object.assign(rec, {
      state: 'unknown',
      openNonce: rec.nonce,
      confirmed: null,
      blockNumber: null,
      minedAt: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      l1FeeWei: null,
      askedRecipient: null,
      note: null,
    });
  }

  async reconcile(rec) {
    if (!this.#isUnresolved(rec)) return;
    try {
      let spent = false;
      if (rec.openNonce != null) {
        spent = (await this.#txCount('latest', rec.sender ?? this.account.address)) > Number(rec.openNonce);
      }
      const receipt = await this.#findReceipt(rec);
      const claimed = spent && !receipt ? await this.#readAirdrop('isClaimed', [rec.nullifier]) : null;
      if (!this.#isUnresolved(rec)) return; // resubmitted or settled meanwhile
      if (receipt) {
        this.spentSeen.delete(rec.id);
        this.claimedSeen.delete(rec.id);
        this.#finalize(rec, receipt);
        return;
      }
      if (!spent) {
        if (rec.state === 'unknown') await this.#settleHopeless(rec);
        return;
      }
      // The nonce went to another tx, so none of ours can land. Believe it only
      // if that still holds a while later: behind a load balancer the node
      // asked for receipts may lag the one asked for the nonce.
      if (!this.spentSeen.has(rec.id)) this.spentSeen.set(rec.id, Date.now());
      if (Date.now() - this.spentSeen.get(rec.id) < this.spentConfirmMs) return;
      this.spentSeen.delete(rec.id);
      rec.openNonce = null;
      if (rec.state === 'unknown') {
        rec.state = 'failed';
        rec.error = claimed
          ? 'nullifier has already been claimed on-chain via another route'
          : 'the tx was dropped without being mined — please resubmit';
      }
      this.#save();
      log('info', 'unresolved claim settled: its tx can no longer land', { id: rec.id, claimed });
    } catch (e) {
      log('debug', 'reconcile postponed', { id: rec.id, error: oneLine(e.shortMessage ?? e.message) });
    }
  }

  /**
   * Settle a claim that can no longer succeed although the nonce of its tx is
   * unspent: it landed via another route, or the claim window closed for good.
   * Its nonce stays open, so reconcile keeps looking for a late receipt. Throws
   * on RPC failure.
   */
  async #settleHopeless(rec) {
    const [claimed, open] = await Promise.all([
      this.#readAirdrop('isClaimed', [rec.nullifier]),
      this.#readAirdrop('isClaimWindowOpen'),
    ]);
    if (rec.state !== 'unknown' || !this.#isUnresolved(rec)) return; // changed meanwhile
    if (open === false) this.closedSince ??= Date.now();
    else this.closedSince = null;
    if (!claimed) this.claimedSeen.delete(rec.id);
    else if (!this.claimedSeen.has(rec.id)) this.claimedSeen.set(rec.id, Date.now());
    // Believe it only if it still holds a while later: it may be the relay's own tx
    // that landed, and a lagging node that has neither its receipt nor the last claims.
    const since = claimed ? this.claimedSeen.get(rec.id) : this.closedSince;
    if (since === null || Date.now() - since < this.spentConfirmMs) return;
    this.claimedSeen.delete(rec.id);
    rec.state = 'failed';
    rec.error = claimed
      ? 'nullifier has already been claimed on-chain via another route'
      : 'claim window closed (deadline passed or cap reached) before the tx was mined — the claim can no longer succeed';
    this.#save();
    log('info', 'unresolved claim settled: it can no longer succeed', { id: rec.id, claimed });
  }

  /**
   * Retry a READ-ONLY RPC call a few times: a transient blip (load-balancer
   * hiccup, provider rate limit, reconnect) must not permanently fail an
   * otherwise-validated claim. Idempotent reads only — never sendTransaction.
   * Throws a descriptive error once all attempts are exhausted. An error that
   * `isFinal` accepts is a real answer, not a blip: rethrown as is, at once.
   */
  async #rpcRetry(fn, label, isFinal = () => false) {
    let lastErr;
    for (let attempt = 1; attempt <= RPC_RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (isFinal(e)) throw e;
        lastErr = e;
        if (attempt < RPC_RETRY_ATTEMPTS) await sleep(this.rpcRetryDelayMs);
      }
    }
    throw new Error(
      `transient RPC failure (${label}) after ${RPC_RETRY_ATTEMPTS} attempts: ` +
        oneLine(lastErr?.shortMessage ?? lastErr?.message)
    );
  }

  /** Time of a broadcast, strictly increasing, so that the order of two is always known. */
  #sendStamp() {
    this.lastSentAt = Math.max(Date.now(), this.lastSentAt + 1);
    return this.lastSentAt;
  }

  /** A tx at this nonce was seen mined, so the next free one is higher. */
  #noteSpent(nonce) {
    const next = Number(nonce) + 1;
    if (next >= this.nonceFloor.nonce) this.nonceFloor = { nonce: next, at: Date.now() };
  }

  /**
   * Tx count of a wallet (default: the relay's). Behind a load balancer the answering node may
   * lag the one that reported our last receipt, so what we saw mined wins.
   */
  async #txCount(blockTag, address = this.account.address) {
    const count = Number(await this.publicClient.getTransactionCount({ address, blockTag }));
    if (address !== this.account.address) return count;
    const { nonce, at } = this.nonceFloor;
    return Date.now() - at < NONCE_FLOOR_MS ? Math.max(count, nonce) : count;
  }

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
      this.balanceKnown = true;
    } catch (e) {
      log('warn', 'balance refresh failed', { error: oneLine(e.message) });
    }
  }

  getBalanceWei() {
    return this.cachedBalanceWei;
  }

  needsDonations() {
    // An unread balance is not an empty one: every claim re-checks it anyway.
    return !this.config.dryRun && this.balanceKnown && this.cachedBalanceWei < this.config.minRelayBalanceWei;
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
        const prio = f.maxPriorityFeePerGas > 0n ? f.maxPriorityFeePerGas : parseGwei('0.005');
        return {
          maxFeePerGas: f.maxFeePerGas,
          maxPriorityFeePerGas: prio < f.maxFeePerGas ? prio : f.maxFeePerGas, // tip > cap is invalid
        };
      }
    } catch {
      /* fall through to block-based estimate */
    }
    const block = await this.#rpcRetry(() => this.publicClient.getBlock({ blockTag: 'latest' }), 'fee estimation');
    const base = block.baseFeePerGas ?? parseGwei('0.05');
    const prio = parseGwei('0.005');
    return { maxFeePerGas: base * 2n + prio, maxPriorityFeePerGas: prio };
  }

  #bumpFees(fees, attempt) {
    const scale = 10n + 3n * BigInt(attempt); // 1.0x, 1.3x, 1.6x, 1.9x
    const cap = this.config.maxFeePerGasWei;
    const clamp = (v) => (cap != null && v > cap ? cap : v);
    return {
      maxFeePerGas: clamp((fees.maxFeePerGas * scale) / 10n),
      maxPriorityFeePerGas: clamp((fees.maxPriorityFeePerGas * scale) / 10n),
    };
  }

  /** What a tx should pay by now: the scheduled bump, but at least the current network price. */
  #targetFees(fees0, attempt, current) {
    const bumped = this.#bumpFees(fees0, attempt);
    const pick = (key) => (current && current[key] > bumped[key] ? current[key] : bumped[key]);
    return { maxFeePerGas: pick('maxFeePerGas'), maxPriorityFeePerGas: pick('maxPriorityFeePerGas') };
  }

  /** Fees that reach the target and are enough over the tx they replace for nodes to accept them (they want +10%). */
  #replacementFees(target, replaced) {
    const pick = (key) => {
      const least = replaced ? (replaced[key] * 9n) / 8n + 1n : 0n;
      return least > target[key] ? least : target[key];
    };
    return { maxFeePerGas: pick('maxFeePerGas'), maxPriorityFeePerGas: pick('maxPriorityFeePerGas') };
  }

  /** True if a tx with these fees already pays the target; raising them would only waste donations. */
  #covers(fees, target) {
    return fees.maxFeePerGas >= target.maxFeePerGas && fees.maxPriorityFeePerGas >= target.maxPriorityFeePerGas;
  }

  /** True if the network currently costs more than the operator agreed to pay. */
  feesTooHigh(fees) {
    return this.config.maxFeePerGasWei != null && fees.maxFeePerGas > this.config.maxFeePerGasWei;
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
   * Throws (err.code === 'DUPLICATE_IN_FLIGHT') if a live (queued/pending) or
   * mined record for this nullifier already exists. This is the last-line guard
   * against the concurrent-POST race: two requests with the same proof can
   * both pass the caller's findByNullifier check before either enqueues
   * (awaits separate the check from the enqueue). Without this guard both
   * records would be broadcast and the loser would revert on-chain,
   * burning relay gas. enqueue() is synchronous, so this check is atomic.
   *
   * Throws (err.code === 'QUEUE_FULL') if there is no room left; like the race
   * guard, only a check made here can't be overtaken by concurrent requests.
   *
   * A failed/unknown record is replaced and points at its replacement, so that
   * whoever polls the original statusUrl learns where the claim moved. Its
   * openNonce and tx hashes carry over, so the new attempt replaces any tx that
   * could still land instead of joining it, and recognizes it if it lands after all.
   */
  enqueue(claim, calldata, sim) {
    const prev = this.findByNullifier(claim.nullifier);
    if (prev && (prev.state === 'queued' || prev.state === 'pending' || prev.state === 'mined')) {
      const err = new Error('nullifier already queued/pending/mined');
      err.code = 'DUPLICATE_IN_FLIGHT';
      err.existingId = prev.id;
      err.existingState = prev.state;
      throw err;
    }
    if (this.queue.length >= this.config.maxQueue) {
      throw Object.assign(new Error('queue is full'), { code: 'QUEUE_FULL' });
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
      sender: prev?.openNonce != null ? (prev.sender ?? null) : null, // wallet that nonce belongs to
      txHashes: prev?.openNonce != null ? [...prev.txHashes] : [], // every tx that may land
      openFees: prev?.openNonce != null ? (prev.openFees ?? null) : null, // fees of the last tx sent at openNonce
      sentAt: prev?.openNonce != null ? (prev.sentAt ?? null) : null, // when that tx was sent (see #sendStamp)
      // Whom the carried-over txs pay: a resubmitted proof may name someone else.
      txRecipients:
        prev?.openNonce != null
          ? { ...Object.fromEntries(prev.txHashes.map((h) => [h, prev.recipient])), ...prev.txRecipients }
          : {},
      rawTx: null, // signed tx, kept only while pending (crash recovery)
      blockNumber: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      l1FeeWei: null,
      error: null,
      minedAt: null,
      needsDonations: false,
      heldSince: null, // when an RPC outage first kept this claim from being sent
      refused: false, // failed before anything was sent for it (see #refuse)
    };
    if (prev) prev.supersededBy = rec.id;
    this.records.set(rec.id, rec);
    this.byNullifier.set(rec.nullifier, rec.id);
    this.queue.push(rec.id);
    this.#save(true); // the claimant is about to be told it is queued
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

  /** Fail a claim before this attempt sent anything. An earlier attempt's tx may still be out. */
  #refuse(rec, error) {
    Object.assign(rec, { state: 'failed', refused: true, error });
  }

  /** Hash of an earlier tx that may still land although this newer attempt was refused, or null. */
  earlierTxHash(rec) {
    return rec.state === 'failed' && rec.refused && rec.openNonce != null ? (rec.txHashes.at(-1) ?? null) : null;
  }

  #kick() {
    if (this.busy) return;
    const id = this.queue.shift();
    if (!id) return;
    this.busy = true;
    this.#process(id)
      .catch((e) => {
        const rec = this.records.get(id);
        if (e instanceof RpcOutage) return this.#hold(rec, e);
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

  /**
   * An RPC outage kept a claim from being sent. That is not the claim's fault, so
   * it stays queued, and the queue pauses before going on. It goes to the back: if
   * only this one claim keeps failing, the others still get their turn.
   */
  async #hold(rec, e) {
    const first = !rec.heldSince;
    rec.heldSince ??= new Date().toISOString();
    if (Date.now() - Date.parse(rec.heldSince) >= this.outageGiveUpMs) {
      this.#refuse(rec, `relay RPC unavailable for too long (${e.label}) — this attempt was NOT submitted and cost no gas; please resubmit later`);
    } else {
      rec.note = "the relay can't reach the Base network right now — the claim stays queued and is sent once it can";
      this.queue.push(rec.id);
    }
    this.#save();
    log(first || rec.state === 'failed' ? 'warn' : 'debug', 'claim not sent: RPC outage (nothing broadcast)', {
      id: rec.id,
      state: rec.state,
      phase: e.label,
      error: e.message,
    });
    await sleep(this.outagePauseMs);
  }

  /**
   * The claim's open nonce is spent: by one of its own txs, or by another? Only
   * a receipt that stays missing for a while proves the latter — the node asked
   * for receipts may lag the one asked for the nonce. Throws on RPC failure.
   */
  async #receiptOfSpentNonce(rec) {
    const deadline = Date.now() + this.spentConfirmMs;
    for (;;) {
      const receipt = await this.#rpcRetry(() => this.#findReceipt(rec), 'receipt lookup');
      const left = deadline - Date.now();
      if (receipt || left <= 0) return receipt;
      await sleep(Math.min(RECEIPT_POLL_MS, left));
    }
  }

  /**
   * A tx that never confirmed blocks every higher nonce, whatever those txs pay.
   * Before a new claim is sent behind one, submit the stuck claim again at its
   * own nonce and the current price. If that claim has landed another way, its
   * tx could only revert, so the new claim takes over its nonce instead.
   * Throws on RPC failure.
   * @returns {Promise<{ blocked: boolean, takeOver?: { nonce: number, fees: object|null } }>}
   */
  async #unblock() {
    for (;;) {
      const stuck = [...this.records.values()].filter((r) => this.#isStuck(r));
      if (stuck.length === 0) return { blocked: false };
      const mined = await this.#rpcRetry(() => this.#txCount('latest'), 'nonce lookup');
      const next = Math.max(mined, await this.#rpcRetry(() => this.#txCount('pending'), 'nonce lookup'));
      // A stuck tx AT the next nonce counts too: the node asked may not know it
      // (load balancer, no tx pool), but the sequencer would refuse the new claim.
      // Lowest nonce first. If two claims share one (see takeOver), the tx sent last
      // is the live one; that need not be the newer claim's (see #hold).
      const other = stuck
        .filter((r) => Number(r.openNonce) >= mined && Number(r.openNonce) <= next)
        .reduce((a, r) => {
          const later = a ? Number(r.openNonce) - Number(a.openNonce) : -1;
          return later < 0 || (later === 0 && (r.sentAt ?? 0) >= (a.sentAt ?? 0)) ? r : a;
        }, null);
      if (!other) return { blocked: false };

      const nonce = Number(other.openNonce);
      const landed = await this.#rpcRetry(() => this.#readAirdrop('isClaimed', [other.nullifier]), 'nullifier check');
      // Settled or resubmitted during the reads above? Then look again: working
      // on the old record too would give one claim two live ones.
      if (!this.#isStuck(other)) continue;
      if (landed) {
        // Claimed by its own tx (nonce spent by now) or by someone else's?
        if ((await this.#rpcRetry(() => this.#txCount('latest'), 'nonce lookup')) > nonce) continue;
        log('info', 'taking over the nonce of a stuck tx whose claim already landed', { id: other.id, nonce });
        return { blocked: false, takeOver: { nonce, fees: other.openFees ?? null } };
      }

      log('info', 're-pricing a stuck tx that blocks the queue', { id: other.id, nonce });
      const { state, error, needsDonations, refused } = other;
      other.state = 'queued';
      let outage = null;
      try {
        await this.#process(other.id);
      } catch (e) {
        if (e instanceof RpcOutage) outage = e;
        else log('error', 're-pricing a stuck tx crashed', { id: other.id, error: oneLine(e.message) });
        other.state = 'failed';
      }
      if (outage && other.openNonce == null) {
        // Its nonce went to another tx, then the RPC failed: nothing of it can land any more.
        if (state === 'queued') other.state = state;
        else other.error = 'the tx was dropped without being mined — please resubmit';
        this.#save();
        throw outage;
      }
      if (other.openNonce == null) continue; // settled — is anything else in the way?
      if (other.state === 'failed') {
        // Not re-sent, but its earlier tx may still land: keep saying so. (A queued
        // resubmission stays queued and gets its own turn.)
        Object.assign(other, { state, error, needsDonations, refused, rawTx: null });
        this.#save();
      }
      if (outage) throw outage;
      return { blocked: true };
    }
  }

  async #process(id) {
    const rec = this.records.get(id);
    if (!rec || rec.state !== 'queued') return;
    rec.note = null; // left by #hold
    rec.refused = false;

    // If an earlier attempt's tx may still land, find out whether its nonce is
    // spent. Unspent: reuse it, so the two txs exclude each other. Spent: that
    // tx is settled, and the isClaimed read below — which MUST come after this
    // one — tells whether it was the claim.
    let nonce = null;
    if (rec.openNonce != null && !this.#isOurs(rec)) {
      // Sent from a previous wallet: this one can't replace it at its nonce.
      const receipt = await this.#findReceipt(rec).catch(() => null);
      if (receipt?.status === 'success') return this.#finalize(rec, receipt);
      if (receipt) this.#accountGas(rec, receipt);
      Object.assign(rec, { openNonce: null, openFees: null, sender: null, txHashes: [] });
    }
    if (rec.openNonce != null) {
      let mined;
      try {
        mined = await this.#rpcRetry(() => this.#txCount('latest'), 'nonce lookup');
      } catch (e) {
        throw new RpcOutage('nonce lookup', e);
      }
      if (mined <= Number(rec.openNonce)) {
        nonce = Number(rec.openNonce);
      } else {
        let receipt;
        try {
          receipt = await this.#receiptOfSpentNonce(rec);
        } catch (e) {
          throw new RpcOutage('receipt lookup', e);
        }
        if (receipt?.status === 'success') return this.#finalize(rec, receipt);
        if (receipt) this.#accountGas(rec, receipt); // the earlier tx reverted
        rec.openNonce = null;
        rec.txHashes = [];
      }
    }
    let replaced = nonce !== null ? parseFees(rec.openFees) : null;

    if (nonce === null) {
      let way;
      try {
        way = await this.#unblock();
      } catch (e) {
        throw new RpcOutage('stuck tx check', e);
      }
      if (way.blocked) {
        this.#refuse(rec, 'an earlier relay transaction is still stuck — this claim was NOT submitted and no gas was spent; please resubmit shortly');
        this.#save();
        log('warn', 'claim not submitted behind a stuck tx', { id: rec.id });
        return;
      }
      if (way.takeOver) {
        nonce = way.takeOver.nonce;
        replaced = parseFees(way.takeOver.fees);
      }
    }
    const reusingNonce = nonce !== null;

    // Re-check chain state after any queue wait. Every check from here to the
    // broadcast must succeed: on an RPC outage the claim goes back to the queue
    // (see #hold) and nothing is sent on unverified grounds.
    let open, claimed;
    try {
      open = await this.#rpcRetry(() => this.#readAirdrop('isClaimWindowOpen'), 'claim window check');
      claimed = await this.#rpcRetry(() => this.#readAirdrop('isClaimed', [rec.nullifier]), 'nullifier check');
    } catch (e) {
      throw new RpcOutage('claim state check', e);
    }
    if (claimed) {
      const receipt = await this.#findReceipt(rec).catch(() => null);
      if (receipt) return this.#finalize(rec, receipt); // our own earlier tx landed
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
      throw new RpcOutage('fee estimation', e);
    }
    if (this.feesTooHigh(fees0)) {
      this.#refuse(rec, "network fees are above this relay's limit — this attempt was NOT submitted and cost no gas; please resubmit later");
      this.#save();
      log('warn', 'network fees above MAX_FEE_GWEI — claim not submitted', {
        id: rec.id,
        maxFeePerGasGwei: formatGwei(fees0.maxFeePerGas),
      });
      return;
    }
    let gas;
    try {
      const est = await this.#rpcRetry(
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
      if (!reason) throw new RpcOutage('claim simulation', e);
      this.#refuse(rec, reason);
      this.#save();
      log('warn', 'claim rejected by simulation', { id: rec.id, reason });
      return;
    }
    if (gas < GAS_MIN) gas = GAS_MIN;
    if (gas > GAS_MAX) gas = GAS_MAX;

    let balance;
    try {
      balance = await this.#rpcRetry(
        () => this.publicClient.getBalance({ address: this.account.address }),
        'balance lookup',
      );
    } catch (e) {
      throw new RpcOutage('balance lookup', e);
    }
    this.cachedBalanceWei = balance;
    this.balanceKnown = true;
    // The HTTP layer checks this too, but the queue may have used up the rest
    // since. A claim with a tx already out may finish on the reserve.
    const belowMinimum = rec.openNonce == null && balance < (this.config.minRelayBalanceWei ?? 0n);
    const worstCost = gas * this.#bumpFees(fees0, MAX_FEE_ESCALATIONS).maxFeePerGas;
    if (belowMinimum || balance < worstCost + RESERVE_WEI) {
      this.#refuse(rec, 'relay is out of gas — this attempt was NOT submitted; donations welcome');
      rec.needsDonations = true;
      this.#save();
      log('warn', 'relay out of gas — claim not submitted', { id: rec.id, balanceWei: balance.toString() });
      return;
    }

    // Send + escalate. The nonce is fetched once: every attempt shares it.
    const affordable = (balance - RESERVE_WEI) / gas;
    const limit = (v) => {
      const cap = this.config.maxFeePerGasWei;
      const max = cap != null && cap < affordable ? cap : affordable;
      return v > max ? max : v;
    };
    if (nonce === null) {
      try {
        nonce = await this.#rpcRetry(() => this.#txCount('pending'), 'nonce lookup');
      } catch (e) {
        throw new RpcOutage('nonce lookup', e);
      }
    }
    for (let attempt = 0; attempt <= MAX_FEE_ESCALATIONS; attempt++) {
      // The price may have moved since the last attempt; if it can't be read,
      // the scheduled bump still applies.
      const current = attempt === 0 ? null : await this.#currentFees().catch(() => null);
      const target = this.#targetFees(fees0, attempt, current);
      const wanted = { maxFeePerGas: limit(target.maxFeePerGas), maxPriorityFeePerGas: limit(target.maxPriorityFeePerGas) };
      const sign = (fees) =>
        this.account.signTransaction({
          type: 'eip1559',
          chainId: CHAIN_ID,
          to: AIRDROP_ADDRESS,
          data: rec.calldata,
          gas: fees.gas,
          maxFeePerGas: fees.maxFeePerGas,
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
          nonce,
        });

      // This claim's last tx still pays enough? Then the network lost it, or needs
      // time: send the very same one again. Signing is deterministic, so an equal
      // hash proves that it is the same (another proof or gas limit gives another).
      let fees = null;
      let rawTx;
      if (replaced && this.#covers(replaced, wanted) && limit(replaced.maxFeePerGas) === replaced.maxFeePerGas) {
        const same = { ...replaced, gas: replaced.gas ?? gas };
        rawTx = await sign(same);
        if (rec.txHashes.includes(keccak256(rawTx))) fees = same;
      }
      const resend = fees !== null;
      if (!resend) {
        const next = this.#replacementFees(target, replaced);
        fees = { maxFeePerGas: limit(next.maxFeePerGas), maxPriorityFeePerGas: limit(next.maxPriorityFeePerGas), gas };
        rawTx = await sign(fees);
      }
      replaced = fees;
      const hash = keccak256(rawTx);
      const before = {
        txHash: rec.txHash,
        txHashes: rec.txHashes,
        rawTx: rec.rawTx,
        attempts: rec.attempts,
        openFees: rec.openFees,
        sentAt: rec.sentAt,
      };
      const { nonce: nonceBefore, openNonce: openNonceBefore } = rec;

      rec.state = 'pending';
      rec.txHash = hash;
      if (!rec.txHashes.includes(hash)) rec.txHashes = [...rec.txHashes, hash];
      rec.rawTx = rawTx;
      rec.nonce = String(nonce);
      rec.openNonce = String(nonce);
      rec.sender = this.account.address;
      rec.openFees = {
        maxFeePerGas: fees.maxFeePerGas.toString(),
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(),
        gas: fees.gas.toString(),
      };
      rec.sentAt = this.#sendStamp();
      rec.attempts = attempt + 1;
      rec.heldSince = null;
      const onDisk = this.#save(true); // MUST be on disk before the tx can reach the network

      let outcome = 'sent';
      if (!onDisk) {
        outcome = 'unsent';
        Object.assign(rec, before);
        log('error', 'cannot write the ledger — tx NOT sent', { id: rec.id, attempt });
        if (attempt === 0) {
          this.#refuse(rec, 'the relay cannot write to its disk — this attempt was NOT submitted and cost no gas; please resubmit later');
          rec.nonce = nonceBefore;
          rec.openNonce = openNonceBefore;
          this.#save(true);
          return;
        }
      }
      try {
        if (onDisk) await this.walletClient.sendRawTransaction({ serializedTransaction: rawTx });
      } catch (e) {
        outcome = sendOutcome(e);
        const error = rpcReason(e);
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
          log('warn', 'replacement tx rejected — still waiting for the earlier one', {
            id: rec.id,
            attempt,
            error: oneLine(e.message),
          });
        }
        if (outcome === 'maybe') {
          log('warn', 'broadcast outcome unclear — waiting for the tx as if it was sent', {
            id: rec.id,
            txHash: hash,
            error,
          });
        }
      }

      if (outcome === 'spent') return this.#settleSpent(rec, before);

      if (outcome !== 'rejected' && outcome !== 'unsent') {
        log('info', 'claim tx broadcast', {
          id: rec.id,
          txHash: hash,
          attempt: attempt + 1,
          resend,
          maxFeePerGasGwei: formatGwei(fees.maxFeePerGas),
        });
      }

      if (rec.txHashes.length === 0) continue; // nothing of ours is out there — no receipt to wait for
      const receipt = await this.#waitForReceipt(rec);
      if (receipt) return this.#finalize(rec, receipt);

      // Don't pay to bump a claim that landed via another route meanwhile, or
      // that can only revert because the window has closed.
      const [claimedAnyway, stillOpen] = await Promise.all([
        this.#readAirdrop('isClaimed', [rec.nullifier]).catch(() => false),
        this.#readAirdrop('isClaimWindowOpen').catch(() => true),
      ]);
      if (claimedAnyway === true) {
        return this.#markUnknown(rec, 'nullifier is now claimed on-chain, but the relay has no receipt for its own tx yet');
      }
      if (stillOpen === false) {
        return this.#markUnknown(rec, 'the claim window closed before the tx confirmed');
      }
    }
    if (rec.txHashes.length === 0) {
      rec.state = 'failed';
      rec.nonce = null;
      rec.openNonce = null;
      rec.error = 'broadcast failed: the network refused the transaction — no gas was spent; please resubmit shortly';
      this.#save(true);
      return;
    }
    this.#markUnknown(rec, 'tx not confirmed after fee escalations');
  }

  /**
   * The network says the nonce of the tx just sent is spent. Either one of this
   * claim's txs was mined, or another tx took the nonce and none of them can land.
   */
  async #settleSpent(rec, before) {
    let receipt;
    try {
      receipt = await this.#receiptOfSpentNonce(rec);
    } catch {
      return this.#markUnknown(rec, 'the nonce of the tx is spent, but the RPC cannot tell by which tx');
    }
    if (receipt) return this.#finalize(rec, receipt);
    if (before.txHashes.length > 0) {
      // Earlier txs of this claim were accepted: leave the verdict to reconcile(), which checks once more.
      return this.#markUnknown(rec, 'the nonce of the tx is spent, but no receipt of it can be found yet');
    }
    this.#noteSpent(rec.openNonce); // the node that handed it out lags behind
    Object.assign(rec, before, {
      state: 'failed',
      rawTx: null,
      nonce: null,
      openNonce: null,
      openFees: null,
      txHashes: [],
      error: 'broadcast failed: nonce too low (another relay transaction used it) — no gas was spent on this claim; please resubmit',
    });
    this.#save(true);
    log('error', 'broadcast failed: nonce already spent by another tx', { id: rec.id });
  }

  /**
   * Mined and reverted receipts both burn real gas — account for both and
   * advance the persisted lifetime total (survives pruning and restarts).
   * Base also charges an L1 data fee on top of gasUsed × price.
   */
  #accountGas(rec, receipt) {
    rec.gasUsed = receipt.gasUsed ? receipt.gasUsed.toString() : null;
    rec.effectiveGasPriceWei = receipt.effectiveGasPrice ? receipt.effectiveGasPrice.toString() : null;
    rec.l1FeeWei = receipt.l1Fee ? receipt.l1Fee.toString() : null;
    const spentWei = this.#gasCost(rec);
    this.gasSpentWei += spentWei;
    this.store.data.totalGasSpentWei = this.gasSpentWei.toString();
    return spentWei;
  }

  #gasCost(rec) {
    return BigInt(rec.gasUsed ?? 0) * BigInt(rec.effectiveGasPriceWei ?? 0) + BigInt(rec.l1FeeWei ?? 0);
  }

  #finalize(rec, receipt) {
    rec.blockNumber = receipt.blockNumber ? receipt.blockNumber.toString() : null;
    rec.txHash = receipt.transactionHash;
    rec.rawTx = null;
    if (rec.openNonce != null) {
      if (this.#isOurs(rec)) this.#noteSpent(rec.openNonce);
      rec.nonce = rec.openNonce; // may have been sent by the attempt this one replaced
    }
    rec.openNonce = null; // the nonce is spent
    const spentWei = this.#accountGas(rec, receipt);
    if (receipt.status === 'success') {
      rec.state = 'mined';
      rec.confirmed = false; // until #confirmMined has seen it a few blocks deep
      rec.minedAt = new Date().toISOString();
      rec.error = null;
      const paid = rec.txRecipients?.[receipt.transactionHash];
      if (paid && paid !== rec.recipient) {
        rec.note = `an earlier submission of this claim was mined first, so the tokens went to its recipient ${paid}, not ${rec.recipient}`;
        rec.askedRecipient = rec.recipient;
        rec.recipient = paid;
      }
      log('info', 'claim mined ✅ 10,000 ZKM minted', {
        id: rec.id,
        txHash: rec.txHash,
        recipient: rec.recipient,
        gasUsed: rec.gasUsed,
        gasEth: formatEther(spentWei),
      });
    } else {
      rec.state = 'failed';
      rec.error =
        'transaction reverted on-chain — most likely a claim race (nullifier claimed via another route) or the window/cap changed between simulation and mining; gas was burned';
      log('error', 'claim tx reverted on-chain (gas burned)', { id: rec.id, txHash: rec.txHash });
    }
    this.#save(true); // terminal state — persist synchronously
  }

  /** Drop the oldest settled records over the cap; never live or unresolved ones. */
  #prune() {
    if (this.records.size <= MAX_PERSISTED_RECORDS) return;
    for (const [id, rec] of this.records) {
      if (this.records.size <= MAX_PERSISTED_RECORDS) break;
      const unsettled = (rec.openNonce != null && this.#isUnresolved(rec)) || (rec.state === 'mined' && rec.confirmed === false);
      if (TERMINAL_STATES.has(rec.state) && !unsettled) {
        if (this.byNullifier.get(rec.nullifier) === id) this.byNullifier.delete(rec.nullifier);
        this.records.delete(id);
      }
    }
  }

  /** True once no tx will ever be signed for this record again. */
  #isFinal(rec) {
    if (rec.supersededBy) return true; // its replacement has its own copy of the proof
    return (rec.state === 'mined' && rec.confirmed !== false) || (rec.state === 'failed' && rec.openNonce == null);
  }

  /** Returns false if an immediate save did NOT reach the disk. */
  #save(immediate = false) {
    this.#prune();
    // The proof is only kept for as long as it may have to be sent (again).
    for (const rec of this.records.values()) if (rec.calldata && this.#isFinal(rec)) rec.calldata = null;
    this.store.data.submissions = [...this.records.values()];
    if (immediate) {
      // Crash-safety: broadcast state (txHash/nonce) and terminal states must
      // hit disk synchronously — the 200ms debounce leaves a window where a
      // crash would lose the txHash and cause a duplicate broadcast on restart.
      this.store.scheduleSave();
      return this.store.flush() !== false;
    }
    this.store.scheduleSave();
    return true;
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
