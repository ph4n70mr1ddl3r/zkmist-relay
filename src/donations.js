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
// Notes / limitations (documented in README):
// - Only plain, successful ETH transfers are counted. ERC-20s sent to the
//   wallet cannot pay gas and are NOT tracked (operator must sweep them).
// - Internal transfers (smart-contract wallets, contracts pushing ETH) are not
//   visible in block tx lists; such donations are reflected in the balance
//   but not attributed in this ledger.
// - Transfers below minValueWei are not listed (they still count toward the
//   balance): dust is nearly free to send, and every entry is kept forever.
// - A donation is confirmed only if its receipt still exists once it is deep
//   enough. One that a reorg removed for good is dropped from the ledger.

import { oneLine } from './util.js';

const MAX_LIVE_BLOCKS_PER_TICK = 24;
const MAX_BACKFILL_BLOCKS_PER_TICK = 48;
const FETCH_CONCURRENCY = 4;
const MAX_CONFIRMS_PER_TICK = 24;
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
   * @param {boolean} opts.dryRun true in DRY_RUN: the wallet is a throwaway, donations are "not accepted"
   */
  constructor({ publicClient, relayAddress, store, confirmations, scanFrom, minValueWei = 1n, dryRun = false, dropMissingMs = DROP_MISSING_MS, log: logFn }) {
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
      try {
        await this.pollOnce();
      } catch (e) {
        this.log('warn', 'donation scan failed', { error: oneLine(e.shortMessage ?? e.message) });
      } finally {
        if (this.#stopped) return; // stop() landed mid-tick — do NOT re-arm
        this.timer = setTimeout(tick, intervalMs);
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

  async pollOnce() {
    const head = await this.publicClient.getBlockNumber();

    // A fresh live scan starts AT the boot head block, so a donation mined in
    // the very block seen at startup is not missed.
    if (this.lastScanned === null) this.lastScanned = head - 1n;
    this.#planBackfill();

    // 1) confirm previously-seen donations
    await this.#confirm(head);

    // 2) new blocks, then any backfill (both capped per tick to spare the RPC)
    await this.#scan(this.lastScanned + 1n, head, MAX_LIVE_BLOCKS_PER_TICK, (upTo) => {
      this.lastScanned = upTo;
      this.store.data.lastScanned = Number(upTo);
    });
    const job = this.store.data.backfill;
    if (this.scanFrom !== null && job && job.next <= job.to) {
      await this.#scan(BigInt(job.next), BigInt(job.to), MAX_BACKFILL_BLOCKS_PER_TICK, (upTo) => {
        job.next = Number(upTo) + 1;
      });
      if (job.next > job.to) this.log('info', 'donation backfill complete', { from: job.from, to: job.to });
    }
  }

  /** Confirm donations that are deep enough and still on the chain. */
  async #confirm(head) {
    const due = this.store.data.donations.filter((d) => !d.confirmed && head >= d.blockNumber + this.confirmations);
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

  /**
   * Scan up to maxBlocks of [from, to], a few at a time. Progress is reported
   * after every batch, so an RPC error only repeats the batch it hit.
   */
  async #scan(from, to, maxBlocks, onProgress) {
    const last = from + BigInt(maxBlocks) - 1n < to ? from + BigInt(maxBlocks) - 1n : to;
    while (from <= last) {
      const batch = [];
      for (let n = from; n <= last && batch.length < FETCH_CONCURRENCY; n++) batch.push(n);
      const found = await Promise.all(batch.map((n) => this.#donationsIn(n)));
      for (const d of found.flat()) this.#record(d);
      from = batch[batch.length - 1] + 1n;
      onProgress(from - 1n);
      this.store.scheduleSave();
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
