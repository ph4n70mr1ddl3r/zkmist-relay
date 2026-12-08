// Tiny JSON-file persistence with atomic writes (tmp + rename).
// Two ledgers: submissions + donations. JSON-safe by design (all values
// are strings/numbers already).

import fs from 'node:fs';
import path from 'node:path';
import { log } from './util.js';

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
    try {
      const raw = fs.readFileSync(this.path, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        // Merge over defaults so new fields survive upgrades.
        this.data = { ...structuredClone(defaults), ...parsed };
      }
    } catch (e) {
      if (e.code !== 'ENOENT') {
        log('warn', `store: could not read ${this.path} — starting from defaults`, { error: e.message });
      }
    }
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

  /** Synchronous atomic save. */
  saveNow() {
    if (!this.#dirty && fs.existsSync(this.path)) return;
    const dir = path.dirname(this.path);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(this.path)}.${process.pid}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.path);
      this.#dirty = false;
    } catch (e) {
      log('error', `store: failed to persist ${this.path}`, { error: e.message });
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  /** Flush any pending debounce (call on shutdown). */
  flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#dirty) this.saveNow();
  }
}
