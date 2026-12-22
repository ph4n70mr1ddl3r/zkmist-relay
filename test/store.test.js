// Unit tests for JsonStore persistence: corrupt-file preservation + merge
// semantics. Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/store.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-store-test-'));
}

test('valid store file loads and merges over defaults (extra fields survive)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ submissions: [{ id: 'a' }], extra: 'keep' }));
    const store = new JsonStore(file, { submissions: [] });
    assert.equal(store.data.submissions[0].id, 'a');
    assert.equal(store.data.extra, 'keep');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt store file is preserved (renamed aside), never silently overwritten', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  try {
    fs.writeFileSync(file, '{"submissions":[{"id":"trunc'); // truncated mid-write
    const store = new JsonStore(file, { submissions: [] });
    assert.deepEqual(store.data, { submissions: [] }, 'defaults are used after corruption');

    const backup = fs.readdirSync(dir).find((f) => f.startsWith('store.json.corrupt-'));
    assert.ok(backup, 'corrupt file must be moved aside, not deleted');
    assert.ok(
      fs.readFileSync(path.join(dir, backup), 'utf8').includes('"id":"trunc'),
      'original bytes must be preserved for forensics'
    );
    assert.equal(fs.existsSync(file), false, 'original path vacated (next save starts fresh)');

    // The store still works: a save recreates a healthy file at the original path.
    store.data.submissions.push({ id: 'fresh' });
    store.scheduleSave();
    store.flush();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).submissions.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveNow leaves no temp files behind across repeated save cycles', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  try {
    const store = new JsonStore(file, { submissions: [] });
    store.data.submissions.push({ id: 'x' });
    store.scheduleSave();
    store.flush();
    store.data.submissions.push({ id: 'y' });
    store.scheduleSave();
    store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.submissions.length, 2, 'both saves landed');
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'no .tmp files may linger after successful saves');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flush reports whether the data reached the disk, and a failed save is retried by the next one', () => {
  const dir = tmpDir();
  try {
    const blocked = path.join(dir, 'data');
    fs.writeFileSync(blocked, ''); // a file where the data dir should be: fails even for root
    const store = new JsonStore(path.join(dir, 'store.json'), { submissions: [] });
    store.path = path.join(blocked, 'store.json');
    store.data.submissions.push({ id: 'x' });
    store.scheduleSave();
    assert.equal(store.flush(), false);
    fs.rmSync(blocked);
    assert.equal(store.flush(), true);
    assert.equal(JSON.parse(fs.readFileSync(store.path, 'utf8')).submissions.length, 1);
    assert.equal(store.flush(), true, 'nothing left to save');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-object top-level JSON (array) is treated as corrupt and moved aside', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  try {
    fs.writeFileSync(file, '[1,2,3]');
    const store = new JsonStore(file, { donations: [] });
    assert.deepEqual(store.data, { donations: [] });
    assert.ok(
      fs.readdirSync(dir).some((f) => f.startsWith('store.json.corrupt-')),
      'array-at-root ledger must be preserved aside, not spread into defaults'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing but unreadable store refuses to start instead of being overwritten later', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-store-test-'));
  try {
    const file = path.join(dir, 'store.json');
    fs.mkdirSync(file); // reading it fails with EISDIR, even for root
    assert.throws(() => new JsonStore(file, { submissions: [] }), /refusing to start/);
    assert.ok(fs.existsSync(file));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
