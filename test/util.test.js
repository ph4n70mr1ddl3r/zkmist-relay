// Unit tests for the X-Forwarded-For rate-limit key (TRUST_PROXY=1 mode).
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { clientIpFromXff, isProxyPeer } from '../src/util.js';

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

test('the LAST XFF hop must parse as a literal IP — garbage/hostnames/ports are rejected', () => {
  // A proxy forwarding the client header untouched must not let the client
  // mint fresh rate-limit keys by rotating the tail with non-IP values.
  assert.equal(clientIpFromXff('203.0.113.7, not-an-ip'), null);
  assert.equal(clientIpFromXff('203.0.113.7, example.com'), null);
  assert.equal(clientIpFromXff('203.0.113.7:443'), null); // port suffix is not an IP literal
  assert.equal(clientIpFromXff('203.0.113.7, '), null); // empty tail after comma
  // Valid IPv6 / IPv6-mapped tails are accepted.
  assert.equal(clientIpFromXff('1.2.3.4, 2001:db8::1'), '2001:db8::1');
  assert.equal(clientIpFromXff('::ffff:203.0.113.9'), '::ffff:203.0.113.9');
});

test('isProxyPeer: loopback, RFC1918, IPv6 ULA/link-local and mapped forms count as proxy peers', () => {
  for (const addr of [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '10.0.0.5',
    '192.168.1.10',
    '172.16.0.1',
    '172.31.255.255',
    'fd00::1',
    'fc00::1',
    'fe80::1',
    '::ffff:10.1.2.3',
  ]) {
    assert.equal(isProxyPeer(addr), true, addr);
  }
});

test('isProxyPeer: public and garbage addresses are never trusted as proxy peers', () => {
  for (const addr of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '::ffff:8.8.8.8', '2001:db8::1', '', null, undefined, 42]) {
    assert.equal(isProxyPeer(addr), false, String(addr));
  }
});
