import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { frameHeadersPermit, inspectFrame, responseFramePolicy } from '../show-frame-policy.mts';

const app = new URL('https://relay.example.com');
const page = new URL('https://example.com/report');
test('show checks all enforced frame-ancestors policies and their precedence over XFO', () => {
  assert.equal(frameHeadersPermit({}, page, app), true);
  assert.equal(frameHeadersPermit({ 'x-frame-options': 'SAMEORIGIN' }, page, app), false);
  assert.equal(frameHeadersPermit({ 'x-frame-options': 'unsupported' }, page, app), true);
  assert.equal(frameHeadersPermit({ 'content-security-policy': "frame-ancestors 'none'" }, page, app), false);
  assert.equal(frameHeadersPermit({ 'content-security-policy': 'frame-ancestors https://*.example.com', 'x-frame-options': 'DENY' }, page, app), true);
  assert.equal(frameHeadersPermit({ 'content-security-policy': ["frame-ancestors *", "frame-ancestors 'self'"] }, page, app), false);
});

test('show rejects the dashboard and mixed content before HTTP', async () => {
  assert.deepEqual(await inspectFrame(app.href, app.href), { allowed: false, reason: 'self' });
  assert.deepEqual(await inspectFrame('http://example.com/', app.href), { allowed: false, reason: 'mixed_content' });
});

test('private dashboard addresses including CGNAT load in the browser without a relay connection', async t => {
  let connections = 0;
  const server = http.createServer((_req, res) => res.end());
  server.on('connection', () => connections++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  const cgnat = [100, 64, 0, 1].join('.');
  for (const host of ['localhost', '[::1]', cgnat]) {
    assert.deepEqual(await inspectFrame(`http://${host}:${port}/report`, 'http://relay.example.com'), { allowed: true, notice: 'private_address' });
  }
  assert.equal(connections, 0);
});

test('a dashboard the relay cannot resolve is left to the browser', async () => {
  assert.deepEqual(await inspectFrame('https://workbox.invalid/', app.href), { allowed: true, notice: 'unverified' });
});

test('only successful dashboard responses can establish a framing restriction', () => {
  const headers = { 'x-frame-options': 'DENY' };
  for (const status of [204, 302, 401, 403, 404, 500]) {
    assert.deepEqual(responseFramePolicy(status, headers, page, app), { allowed: true, notice: 'unverified' });
  }
  assert.deepEqual(responseFramePolicy(200, headers, page, app), { allowed: false, reason: 'frame_policy' });
  assert.deepEqual(responseFramePolicy(200, {}, page, app), { allowed: true });
});
