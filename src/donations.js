// Donation ledger — anyone can fund the relay's gas wallet by sending
// native ETH on Base directly to the relay address (permissionless).
// We track incoming transfers by scanning new blocks for txs with
// to == relayAddress && value > 0.
//
// Restart safety: the scan watermark (lastScanned) is persisted and entries
// are deduped by tx hash, so restarts and DONATION_SCAN_FROM backfills never
// double-count a donation.
//
// Notes / limitations (documented in README):
// - Only plain ETH transfers are counted. ERC-20s sent to the wallet cannot
//   pay gas and are NOT tracked here (operator must sweep them manually).
// - Internal transfers (e.g. from smart contracts pushing ETH) are not
//   visible in block tx lists; such donations are reflected in the balance
//   but not attributed in this ledger.

import { oneLine } from './util.js';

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
   * @param {boolean} opts.dryRun true in DRY_RUN: the wallet is a throwaway, donations are "not accepted"
   */
  constructor({ publicClient, relayAddress, store, confirmations, scanFrom, dryRun = false, log: logFn }) {
    this.publicClient = publicClient;
    this.relayAddress = relayAddress;
    this.dryRun = dryRun;
    this.store = store;
    this.confirmations = confirmations;
    this.scanFrom = scanFrom;
    this.log = logFn;
    this.timer = null;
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

    if (this.lastScanned === null) {
      // `lastScanned` is the highest block FULLY processed, so the resume
      // point starts one BELOW the first block we want examined: a
      // DONATION_SCAN_FROM backfill must include the block named in the
      // config, and a fresh live scan re-checks the boot head block (a
      // donation mined in the very block seen at startup is not missed).
      // The seenTxHashes dedup guard makes any overlap safe.
      if (this.scanFrom !== null && this.scanFrom <= head) {
        this.lastScanned = this.scanFrom - 1n;
      } else {
        this.lastScanned = head - 1n;
      }
    }

    // 1) confirm previously-seen donations
    let changed = false;
    for (const d of this.store.data.donations) {
      if (!d.confirmed && head >= d.blockNumber + this.confirmations) {
        d.confirmed = true;
        changed = true;
      }
    }

    // 2) scan new blocks (cap per tick to avoid hammering the RPC)
    const MAX_BLOCKS_PER_TICK = 24;
    let from = this.lastScanned + 1n;
    let scannedUpTo = this.lastScanned;
    let n = 0;
    while (from <= head && n < MAX_BLOCKS_PER_TICK) {
      const blockNumber = from;
      const block = await this.publicClient.getBlock({ blockNumber, includeTransactions: true });
      for (const tx of block.transactions) {
        if (
          tx.to &&
          tx.to.toLowerCase() === this.relayAddress.toLowerCase() &&
          tx.from.toLowerCase() !== this.relayAddress.toLowerCase() &&
          tx.value > 0n
        ) {
          if (this.seenTxHashes.has(tx.hash)) continue; // already recorded by a previous run/rescan
          this.seenTxHashes.add(tx.hash);
          this.store.data.donations.push({
            txHash: tx.hash,
            from: tx.from,
            valueWei: tx.value.toString(),
            blockNumber: Number(blockNumber),
            confirmed: false,
            seenAt: new Date().toISOString(),
          });
          this.log('info', 'donation received', {
            from: tx.from,
            valueEth: Number(tx.value) / 1e18,
            txHash: tx.hash,
            blockNumber: Number(blockNumber),
          });
          changed = true;
        }
      }
      scannedUpTo = blockNumber;
      from += 1n;
      n += 1;
    }
    if (scannedUpTo !== this.lastScanned) {
      this.lastScanned = scannedUpTo;
      this.store.data.lastScanned = Number(scannedUpTo); // persisted resume point
      changed = true;
    }

    if (changed) this.store.scheduleSave();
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
