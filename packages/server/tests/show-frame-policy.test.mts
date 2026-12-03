import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameHeadersPermit, inspectFrame } from '../show-frame-policy.mts';

const app = new URL('https://relay.example.com');
const page = new URL('https://example.com/report');
test('show checks all enforced frame-ancestors policies and their precedence over XFO', () => {
  assert.equal(frameHeadersPermit({}, page, app), true);
  assert.equal(frameHeadersPermit({ 'x-frame-options': 'SAMEORIGIN' }, page, app), false);
  assert.equal(frameHeadersPermit({ 'content-security-policy': "frame-ancestors 'none'" }, page, app), false);
  assert.equal(frameHeadersPermit({ 'content-security-policy': 'frame-ancestors https://*.example.com', 'x-frame-options': 'DENY' }, page, app), true);
  assert.equal(frameHeadersPermit({ 'content-security-policy': ["frame-ancestors *", "frame-ancestors 'self'"] }, page, app), false);
});

test('show rejects the dashboard, mixed content and private addresses before HTTP', async () => {
  assert.deepEqual(await inspectFrame(app.href, app.href), { allowed: false, reason: 'self' });
  assert.deepEqual(await inspectFrame('http://example.com/', app.href), { allowed: false, reason: 'mixed_content' });
  assert.deepEqual(await inspectFrame('https://localhost/report', app.href), { allowed: false, reason: 'private_address' });
});
