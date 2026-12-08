// Unit tests for the X-Forwarded-For rate-limit key (TRUST_PROXY=1 mode).
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { clientIpFromXff } from '../src/util.js';

test('single-hop XFF (overwrite-style proxy) is used as-is', () => {
  assert.equal(clientIpFromXff('203.0.113.7'), '203.0.113.7');
  assert.equal(clientIpFromXff(' 203.0.113.7 '), '203.0.113.7');
});

test('multi-hop XFF: the LAST (proxy-appended) hop wins, not the spoofable leftmost', () => {
  // Append-style proxy: "client-supplied, proxy-seen"
  assert.equal(clientIpFromXff('1.2.3.4, 198.51.100.9'), '198.51.100.9');
  // An attacker rotating fake leftmost entries must not change the key:
  assert.equal(clientIpFromXff('9.9.9.9, 198.51.100.9'), '198.51.100.9');
  assert.equal(clientIpFromXff('9.9.9.9, 9.9.9.8, 198.51.100.9'), '198.51.100.9');
});

test('garbage or empty XFF yields null so the caller falls back to the socket address', () => {
  assert.equal(clientIpFromXff(undefined), null);
  assert.equal(clientIpFromXff(''), null);
  assert.equal(clientIpFromXff('  ,  '), null);
  assert.equal(clientIpFromXff(','), null);
  assert.equal(clientIpFromXff(42), null);
});
