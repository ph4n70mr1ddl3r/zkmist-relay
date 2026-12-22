// Tiny JSON-file persistence with atomic writes (tmp + rename).
// Two ledgers: submissions + donations. JSON-safe by design (all values
// are strings/numbers already).

import fs from 'node:fs';
import path from 'node:path';
import { log, oneLine } from './util.js';

export class JsonStore {
  #timer = null;
  #dirty = false;

  /**
   * @param {string} filePath absolute or relative path to the JSON file
   * @param {object} initial fallback contents if the file doesn't exist / is corrupt
   */
  constructor(filePath, initial) {
    this.path = path.resolve(filePath);
    this.data = structuredClone(initial);
    this.#load(initial);
  }

  #load(defaults) {
    let raw;
    try {
      raw = fs.readFileSync(this.path, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return;
      // It exists but can't be read. Starting from defaults would overwrite it
      // on the next save (rename needs no permission on the file itself).
      throw new Error(`store: cannot read ${this.path} — refusing to start and overwrite it: ${oneLine(e.message)}`);
    }

    let parsed;
    let parseError = null;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parseError = e;
    }
    const isPlainObject =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);

    // Corrupt/unusable ledger: move it aside instead of letting the next save
    // overwrite it. For submissions.json that file IS the crash-recovery trail
    // (pending txHashes, nullifier dedup, gas accounting) — silently resetting
    // it would silently re-enable double broadcasts after a restart.
    if (parseError || !isPlainObject) {
      const backup = `${this.path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const cause = parseError
        ? oneLine(parseError.message)
        : `unexpected top-level ${Array.isArray(parsed) ? 'array' : typeof parsed}`;
      try {
        fs.renameSync(this.path, backup);
        log('error', `store: ${this.path} is corrupt — preserved at ${backup}; starting from defaults`, {
          error: cause,
        });
      } catch (e2) {
        throw new Error(
          `store: ${this.path} is corrupt (${cause}) and could not be moved aside — refusing to start and overwrite it: ${oneLine(e2.message)}`
        );
      }
      return;
    }

    // Merge over defaults so new fields survive upgrades.
    this.data = { ...structuredClone(defaults), ...parsed };
  }

  /** Debounced save (coalesces bursts). */
  scheduleSave() {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.saveNow();
    }, 200);
    this.#timer.unref?.();
  }

  /**
   * Synchronous atomic save: write → fsync → rename (→ best-effort dir fsync).
   * @returns {boolean} false if the data did NOT reach the disk
   */
  saveNow() {
    if (!this.#dirty && fs.existsSync(this.path)) return true;
    const dir = path.dirname(this.path);
    const tmp = path.join(dir, `.${path.basename(this.path)}.${process.pid}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      // The bytes must reach stable storage BEFORE the rename becomes visible,
      // so the crash-safety contract (a broadcast txHash survives) covers host
      // power loss, not just process crashes — a plain writeFileSync only
      // guarantees the latter.
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(this.data, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.path);
      this.#dirty = false;
      // Best-effort: make the rename itself durable. Opening a directory is
      // not portable to every platform — skip silently where unsupported.
      try {
        const dfd = fs.openSync(dir, 'r');
        try {
          fs.fsyncSync(dfd);
        } finally {
          fs.closeSync(dfd);
        }
      } catch { /* directory fsync unavailable — best effort */ }
      return true;
    } catch (e) {
      log('error', `store: failed to persist ${this.path}`, { error: e.message });
      try { fs.rmSync(tmp, { force: true }); } catch {}
      return false; // still dirty — the next save retries
    }
  }

  /** Write any unsaved changes now. Returns false if they did NOT reach the disk. */
  flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    return this.#dirty ? this.saveNow() : true;
  }
}
