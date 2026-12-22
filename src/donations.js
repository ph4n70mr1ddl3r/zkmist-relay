// Donation ledger — anyone can fund the relay's gas wallet by sending
// native ETH on Base directly to the relay address (permissionless).
// We track incoming transfers by scanning new blocks for txs with
// to == relayAddress && value > 0.
//
// Restart safety: the scan watermark (lastScanned) is persisted and entries
// are deduped by tx hash, so restarts and DONATION_SCAN_FROM backfills never
// double-count a donation. A backfill has its own persisted cursor: it can be
// requested at any time and never delays the live scan.
//
// Speed: Base makes several blocks per second, so reading every block barely
// keeps up. The relay wallet can't lose ETH without using a nonce, so if its
// balance AND nonce are the same at both ends of a range, no donation arrived
// in it and the range is skipped. RPCs that don't serve old state are fine too:
// every block is then read, without pausing until the scan has caught up.
//
// Reorgs: each block is read once, so the scan stays a little behind the head. A
// donation in a block that replaced one already read would never be seen.
//
// Notes / limitations (documented in README):
// - Only plain, successful ETH transfers are counted. ERC-20s sent to the
//   wallet cannot pay gas and are NOT tracked (operator must sweep them).
// - Internal transfers (smart-contract wallets, contracts pushing ETH) are not
//   visible in block tx lists; such donations are reflected in the balance
//   but not attributed in this ledger.
// - Transfers below minValueWei are not listed (they still count toward the
//   balance): dust is nearly free to send, and every entry is kept forever.
// - A donation is confirmed only if its receipt still exists once it is deep
//   and old enough (blocks alone say little: their pace can change). One that a reorg removed for good is dropped from the ledger.

import { oneLine } from './util.js';

const MAX_LIVE_BLOCKS_PER_TICK = 24;
const MAX_BACKFILL_BLOCKS_PER_TICK = 48;
const FETCH_CONCURRENCY = 4;
const MAX_CONFIRMS_PER_TICK = 24;
const SEARCH_CHUNK = 24n; // a change in the wallet is located to within this many blocks
const SCAN_LAG_BLOCKS = 25n; // about 5s; far deeper than reorgs on Base usually go
const CONFIRM_MS = 20_000;
const DROP_MISSING_MS = 10 * 60_000;

export class DonationTracker {
  // Guard for stop() racing an in-flight tick: without it, the finally in
  // start()'s tick re-arms the timer after stop() and polling silently
  // continues (extra poll during shutdown; leaked live timer in tests).
  #stopped = false;

  /**
   * @param {object} opts
   * @param {import('viem').PublicClient} opts.publicClient
   * @param {string|null} opts.relayAddress checksummed address (null in dry-run)
   * @param {import('./store.js').JsonStore} opts.store  { donations: [] }
   * @param {number} opts.confirmations blocks before a donation is confirmed
   * @param {bigint|null} opts.scanFrom backfill from this block (null = live only)
   * @param {bigint} [opts.minValueWei] smallest transfer worth listing
   * @param {number} [opts.dropMissingMs] how long a receipt must stay missing before its donation is dropped
   * @param {number} [opts.confirmMs] how long ago a donation must have been seen to be confirmed
   * @param {bigint} [opts.scanLagBlocks] how far the scan stays behind the head
   * @param {boolean} opts.dryRun true in DRY_RUN: the wallet is a throwaway, donations are "not accepted"
   */
  constructor({ publicClient, relayAddress, store, confirmations, scanFrom, minValueWei = 1n, dryRun = false, dropMissingMs = DROP_MISSING_MS, confirmMs = CONFIRM_MS, scanLagBlocks = SCAN_LAG_BLOCKS, log: logFn }) {
    this.publicClient = publicClient;
    this.relayAddress = relayAddress;
    this.dryRun = dryRun;
    this.store = store;
    this.confirmations = confirmations;
    this.scanFrom = scanFrom;
    this.minValueWei = minValueWei;
    this.log = logFn;
    this.timer = null;
    this.dropMissingMs = dropMissingMs;
    this.confirmMs = confirmMs;
    this.scanLagBlocks = scanLagBlocks;
    /** @type {Map<string, number>} txHash -> when its receipt was first found missing */
    this.missingSince = new Map();
    // Highest block fully processed for incoming-transfer detection. Restored
    // from the store so restarts resume where the previous run left off
    // instead of rescanning (and re-attributing) the same blocks.
    this.lastScanned =
      typeof this.store.data.lastScanned === 'number' && Number.isSafeInteger(this.store.data.lastScanned)
        ? BigInt(this.store.data.lastScanned)
        : null;
    if (!Array.isArray(this.store.data.donations)) this.store.data.donations = [];
    // Dedup guard: a tx is recorded at most once, even if a restart with a
    // legacy ledger (no watermark) or a DONATION_SCAN_FROM backfill rescans it.
    this.seenTxHashes = new Set(this.store.data.donations.map((d) => d?.txHash).filter(Boolean));
  }

  start(intervalMs = 2500) {
    // No wallet (keyless dry-run) or DRY_RUN with a throwaway key: in both
    // cases the landing page tells donors "donations are not accepted here",
    // so there is nothing to attribute — never poll or track.
    if (!this.relayAddress || this.dryRun) return;
    this.#stopped = false;
    const tick = async () => {
      let delay = intervalMs;
      try {
        if (await this.pollOnce()) delay = 0;
      } catch (e) {
        this.log('warn', 'donation scan failed', { error: oneLine(e.shortMessage ?? e.message) });
      } finally {
        if (this.#stopped) return; // stop() landed mid-tick — do NOT re-arm
        this.timer = setTimeout(tick, delay);
        this.timer.unref?.();
      }
    };
    this.timer = setTimeout(tick, intervalMs);
    this.timer.unref?.();
    this.log('info', 'donation tracker started', {
      relayAddress: this.relayAddress,
      confirmations: this.confirmations,
      scanFrom: this.scanFrom,
    });
  }

  stop() {
    this.#stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** @returns {Promise<boolean>} true if there are more live blocks to read right away */
  async pollOnce() {
    const head = await this.publicClient.getBlockNumber();
    const settled = head - this.scanLagBlocks; // newer blocks may still be replaced

    // A fresh live scan starts AT the boot head block, so a donation mined in
    // the very block seen at startup is not missed.
    // Saved at once: a restart before the first block is read must not skip any.
    if (this.lastScanned === null) {
      this.lastScanned = head - 1n;
      this.store.data.lastScanned = Number(this.lastScanned);
      this.store.scheduleSave();
    }
    this.#planBackfill();

    // 1) confirm previously-seen donations
    await this.#confirm(head);

    // 2) new blocks, then any backfill (both capped per tick to spare the RPC)
    await this.#scan(this.lastScanned + 1n, settled, MAX_LIVE_BLOCKS_PER_TICK, (upTo) => {
      this.lastScanned = upTo;
      this.store.data.lastScanned = Number(upTo);
    });
    if (this.lastScanned < settled) return true; // live blocks come first
    const job = this.store.data.backfill;
    if (this.scanFrom !== null && job && job.next <= job.to) {
      const to = BigInt(job.to) < settled ? BigInt(job.to) : settled;
      await this.#scan(BigInt(job.next), to, MAX_BACKFILL_BLOCKS_PER_TICK, (upTo) => {
        job.next = Number(upTo) + 1;
      });
      if (job.next > job.to) this.log('info', 'donation backfill complete', { from: job.from, to: job.to });
    }
    return false;
  }

  /** Confirm donations that are deep enough and still on the chain. */
  async #confirm(head) {
    const due = this.store.data.donations.filter(
      (d) =>
        !d.confirmed &&
        head >= d.blockNumber + this.confirmations &&
        !(Date.now() - Date.parse(d.seenAt) < this.confirmMs), // an unreadable date doesn't block it
    );
    for (const d of due.slice(0, MAX_CONFIRMS_PER_TICK)) {
      let receipt;
      try {
        receipt = await this.publicClient.getTransactionReceipt({ hash: d.txHash });
      } catch (e) {
        if (e?.name !== 'TransactionReceiptNotFoundError') {
          this.log('debug', 'donation confirmation postponed', { error: oneLine(e.shortMessage ?? e.message) });
          return; // the RPC failed to answer — ask again next tick
        }
        // Reorged out, or just a lagging node: only a lasting absence counts.
        if (!this.missingSince.has(d.txHash)) this.missingSince.set(d.txHash, Date.now());
        if (Date.now() - this.missingSince.get(d.txHash) >= this.dropMissingMs) this.#drop(d);
        continue;
      }
      this.missingSince.delete(d.txHash);
      if (receipt.status !== 'success') {
        this.#drop(d);
        continue;
      }
      const minedIn = Number(receipt.blockNumber ?? d.blockNumber);
      if (minedIn === d.blockNumber) {
        d.confirmed = true;
      } else {
        // A reorg moved it to another block: count confirmations from there.
        this.#remove(d);
        d.blockNumber = minedIn;
        d.seenAt = new Date().toISOString();
        this.#insert(d);
      }
      this.store.scheduleSave();
    }
  }

  #remove(d) {
    const all = this.store.data.donations;
    all.splice(all.indexOf(d), 1);
  }

  #drop(d) {
    this.#remove(d);
    this.missingSince.delete(d.txHash);
    this.seenTxHashes.delete(d.txHash);
    this.store.scheduleSave();
    this.log('warn', 'donation dropped — its tx is no longer on the chain', { txHash: d.txHash, blockNumber: d.blockNumber });
  }

  /** Start a backfill if DONATION_SCAN_FROM asks for one that hasn't been started. */
  #planBackfill() {
    if (this.scanFrom === null || this.scanFrom > this.lastScanned) return;
    const from = Number(this.scanFrom);
    if (this.store.data.backfill?.from === from) return; // running or done
    this.store.data.backfill = { from, next: from, to: Number(this.lastScanned) };
    this.store.scheduleSave();
    this.log('info', 'donation backfill started', { from, blocks: Number(this.lastScanned) - from + 1 });
  }

  /** Balance and nonce of the wallet after a block; null if the RPC can't tell. */
  async #walletAt(blockNumber) {
    if (blockNumber < 0n) return null;
    try {
      const at = { address: this.relayAddress, blockNumber };
      const [balance, nonce] = await Promise.all([
        this.publicClient.getBalance(at),
        this.publicClient.getTransactionCount(at),
      ]);
      return `${balance}/${nonce}`;
    } catch {
      return null; // no old state, or an outage — reading the blocks will tell
    }
  }

  /**
   * Last block of [from, to] up to which certainly no donation arrived;
   * from - 1 if there is none, or if that can't be told.
   */
  async #quietUntil(from, to) {
    const [before, after] = await Promise.all([this.#walletAt(from - 1n), this.#walletAt(to)]);
    if (before === null || after === null) return from - 1n;
    if (before === after) return to;
    let quiet = from - 1n;
    let changed = to;
    while (changed - quiet > SEARCH_CHUNK) {
      const mid = (quiet + changed) / 2n;
      if ((await this.#walletAt(mid)) === before) quiet = mid;
      else changed = mid;
    }
    return quiet;
  }

  /**
   * Scan [from, to]: skip the quiet stretches and read at most maxBlocks blocks,
   * a few at a time. Progress is reported after every step, so an RPC error only
   * repeats the step it hit.
   */
  async #scan(from, to, maxBlocks, onProgress) {
    const done = (upTo) => {
      from = upTo + 1n;
      onProgress(upTo);
      this.store.scheduleSave();
    };
    while (from <= to && maxBlocks > 0) {
      const quiet = await this.#quietUntil(from, to);
      if (quiet >= from) done(quiet);
      const end = from + SEARCH_CHUNK - 1n < to ? from + SEARCH_CHUNK - 1n : to;
      while (from <= end && maxBlocks > 0) {
        const batch = [];
        for (let n = from; n <= end && batch.length < Math.min(FETCH_CONCURRENCY, maxBlocks); n++) batch.push(n);
        const found = await Promise.all(batch.map((n) => this.#donationsIn(n)));
        for (const d of found.flat()) this.#record(d);
        maxBlocks -= batch.length;
        done(batch[batch.length - 1]);
      }
    }
  }

  async #donationsIn(blockNumber) {
    const relay = this.relayAddress.toLowerCase();
    const block = await this.publicClient.getBlock({ blockNumber, includeTransactions: true });
    const found = [];
    for (const tx of block.transactions) {
      if (tx.to?.toLowerCase() !== relay || tx.from.toLowerCase() === relay || tx.value <= 0n || tx.value < this.minValueWei) continue;
      if (this.seenTxHashes.has(tx.hash)) continue; // recorded by a previous run/rescan
      // Being in a block does not mean the ETH arrived: Base includes L1
      // deposits that FAILED, with whatever value their sender made up.
      const receipt = await this.publicClient.getTransactionReceipt({ hash: tx.hash });
      if (receipt.status !== 'success') continue;
      found.push({
        txHash: tx.hash,
        from: tx.from,
        valueWei: tx.value.toString(),
        blockNumber: Number(blockNumber),
        confirmed: false,
        seenAt: new Date().toISOString(),
      });
    }
    return found;
  }

  /** Insert in block order: a backfill finds old donations after new ones. */
  #insert(d) {
    const all = this.store.data.donations;
    let i = all.length;
    while (i > 0 && all[i - 1].blockNumber > d.blockNumber) i--;
    all.splice(i, 0, d);
  }

  #record(d) {
    if (this.seenTxHashes.has(d.txHash)) return;
    this.seenTxHashes.add(d.txHash);
    this.#insert(d);
    this.log('info', 'donation received', {
      from: d.from,
      valueEth: Number(d.valueWei) / 1e18,
      txHash: d.txHash,
      blockNumber: d.blockNumber,
    });
  }

  /** Newest-first, paginated. */
  list(limit = 25, offset = 0) {
    const all = this.store.data.donations;
    const end = Math.max(0, all.length - offset);
    const start = Math.max(0, end - limit);
    return all.slice(start, end).reverse();
  }

  totals() {
    let totalWei = 0n;
    let count = 0;
    for (const d of this.store.data.donations) {
      totalWei += BigInt(d.valueWei);
      count += 1;
    }
    return { totalWei, count };
  }
}
