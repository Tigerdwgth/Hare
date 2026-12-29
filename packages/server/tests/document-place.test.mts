// The place of a document that a page names (packages/server/document-place.mts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentPlace } from '../document-place.mts';

const PLAN = { machineId: 'workbox', path: '/w/film/plan.md', name: 'The plan' };

test('a file on a machine or an address on the web, tidied up; anything else is refused', () => {
  assert.deepEqual(documentPlace({ ...PLAN, path: '/w/film/../plan.md', extra: 1 }), { ...PLAN, path: '/w/plan.md' });
  assert.deepEqual(documentPlace({ name: 'Outline', url: 'https://example.com/plan' }), { name: 'Outline', url: 'https://example.com/plan' });
  for (const doc of ['plan.md', {}, { ...PLAN, path: 'plan.md' }, { ...PLAN, path: '/w/a\n# T-1 other' }, { ...PLAN, machineId: '' }, { ...PLAN, name: ' ' }, { ...PLAN, name: 'x'.repeat(201) },
    { name: 'a', url: 'javascript:alert(1)' }, { name: 'a', url: 'https://example.com/\nmore' }]) {
    assert.equal(documentPlace(doc), undefined, JSON.stringify(doc));
  }
});
