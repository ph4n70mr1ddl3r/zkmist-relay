// Unit tests for the X-Forwarded-For rate-limit key (TRUST_PROXY=1 mode).
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpRequestError } from 'viem';
import { clientIpFromXff, errorResponse, httpError, isProxyPeer, oneLine, parseProxyList, rateLimitKey } from '../src/util.js';

test('oneLine strips viem JSON-RPC request bodies (may embed claim calldata)', () => {
  const msg = [
    'HTTP request failed.',
    '',
    'URL: http://127.0.0.1:1/',
    'Request body: {"method":"eth_estimateGas","params":[{"data":"0x49ea6e7d0000...proofbytes-and-nullifier"}]}',
    '',
    'Details: fetch failed',
    'Version: viem@2.58.10',
  ].join('\n');
  const out = oneLine(msg);
  assert.ok(!out.includes('0x49ea6e7d'), 'calldata must be stripped: ' + out);
  assert.ok(!out.includes('"method"'), 'request body must not survive: ' + out);
  assert.ok(out.includes('Request body: <stripped>'), 'a placeholder keeps the shape readable: ' + out);
  assert.ok(out.includes('Details: fetch failed'), 'the useful error must survive: ' + out);
  assert.ok(out.includes('URL: http://127.0.0.1:1/'), 'the URL must survive: ' + out);
  assert.ok(!out.includes('\n'), 'still one line');
});

test('oneLine reduces URLs to their origin — paths, queries and userinfo may embed RPC keys', () => {
  for (const url of [
    'https://base.example.com/v3/SECRETKEY',
    'https://base.example.com/?apikey=SECRETKEY',
    'https://user:SECRETKEY@base.example.com/',
    'wss://base.example.com/ws/SECRETKEY',
  ]) {
    const out = oneLine(`HTTP request failed.\n\nURL: ${url}\nDetails: fetch failed`);
    assert.ok(!out.includes('SECRETKEY'), out);
    assert.ok(out.includes('base.example.com'), 'the host must survive: ' + out);
    assert.ok(out.includes('Details: fetch failed'), out);
  }
});

test('oneLine strips a message that is ONLY a request body, and passes clean messages through', () => {
  assert.equal(oneLine('Request body: {"secret":"x"}'), 'Request body: <stripped>');
  assert.equal(oneLine('plain error'), 'plain error');
  assert.equal(oneLine('multi\nline\nerror'), 'multi | line | error');
  assert.ok(oneLine(undefined) === '');
});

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

test('rateLimitKey: one key per IPv6 /64, however the address is written; IPv4 stays exact', () => {
  const key = '2001:db8:1:2::/64';
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:0DB8:0001:0002:0:0:0:9']) {
    assert.equal(rateLimitKey(ip), key, ip);
  }
  assert.notEqual(rateLimitKey('2001:db8:1:3::1'), key);
  assert.equal(rateLimitKey('::1'), '0:0:0:0::/64');
  assert.equal(rateLimitKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(rateLimitKey('203.0.113.7'), '203.0.113.7');
  assert.equal(rateLimitKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(rateLimitKey('unknown'), 'unknown');
});

test('errorResponse: only httpError messages reach clients, never those of viem (they contain the RPC URL)', () => {
  assert.deepEqual(errorResponse(httpError(429, 'slow down', { retryAfterSeconds: 60 })), {
    status: 429,
    payload: { error: 'slow down', retryAfterSeconds: 60 },
  });
  const leaky = new HttpRequestError({ body: {}, url: 'https://rpc.example/v3/SECRETKEY', status: 502 });
  assert.equal(leaky.status, 502);
  for (const e of [leaky, new Error('boom'), null]) {
    assert.deepEqual(errorResponse(e), { status: 500, payload: { error: 'internal error' } });
  }
});

test('parseProxyList: IPs and CIDR ranges of both families; anything else is refused', () => {
  const trusted = parseProxyList(' 203.0.113.7, 100.64.0.0/10 ,2001:db8::/32,');
  for (const ip of ['203.0.113.7', '::ffff:203.0.113.7', '100.64.0.9', '2001:db8::1', '127.0.0.1']) {
    assert.equal(isProxyPeer(ip, trusted), true, ip);
  }
  for (const ip of ['203.0.113.8', '100.128.0.1', '2001:db9::1', 'garbage', undefined]) {
    assert.equal(isProxyPeer(ip, trusted), false, String(ip));
  }
  for (const empty of [undefined, '', ' , ']) assert.equal(parseProxyList(empty), null);
  for (const bad of ['proxy.example', '1.2.3', '1.2.3.4/33', '1.2.3.4/', '1.2.3.4/x', '1.2.3.4/8/8', '0.0.0.0/0', '::/0', '::1/129']) {
    assert.throws(() => parseProxyList(bad), /not an IP address or CIDR range/, bad);
  }
});
