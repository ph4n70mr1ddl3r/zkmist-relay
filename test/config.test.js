// Unit tests for .env loading: a missing file is silent, an existing but
// unloadable file warns loudly (instead of being silently ignored), and a
// valid file is applied. Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadEnvFile } from '../src/config.js';

/** Capture log() output (warn/info go through console.log) around fn(). */
function captureConsoleLogs(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

// loadEnvFile() resolves `.env` relative to CWD, so each test runs in an
// isolated temp dir. Safe here: node --test runs each test FILE in its own
// process, so chdir never leaks into other files.
function withTempCwd(dir, fn) {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(cwd);
  }
}

test('missing .env file is silent (no warning)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-env-missing-'));
  try {
    const lines = withTempCwd(dir, () => captureConsoleLogs(() => loadEnvFile()));
    assert.equal(lines.length, 0, 'no .env present → no warnings');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('existing but unloadable .env warns loudly that it is ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-env-broken-'));
  try {
    // A directory named .env is deterministically unreadable as a file on
    // every Node version (EISDIR / ERR_INVALID_ARG_TYPE — anything but ENOENT).
    fs.mkdirSync(path.join(dir, '.env'));
    const lines = withTempCwd(dir, () => captureConsoleLogs(() => loadEnvFile()));
    assert.equal(lines.length, 1, 'exactly one warning');
    assert.ok(lines[0].includes('.env'), 'warning mentions .env');
    assert.ok(lines[0].includes('IGNORED'), 'warning says the settings are ignored');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('valid .env is loaded (KEY=VALUE applied, no warnings)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-env-valid-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'ZKMIST_CONFIG_TEST_VAR=works\n');
    const lines = withTempCwd(dir, () => captureConsoleLogs(() => loadEnvFile()));
    assert.equal(lines.length, 0, 'valid .env → no warnings');
    assert.equal(process.env.ZKMIST_CONFIG_TEST_VAR, 'works');
  } finally {
    delete process.env.ZKMIST_CONFIG_TEST_VAR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
