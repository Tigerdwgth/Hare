import { expect, test } from 'vitest';
import { outlineFrom, placeFrom } from '../src/docs/frame-page';

test('a page in a frame is believed only as far as what it says has the right form', () => {
  const heading = { text: 'Results', level: 2 };
  expect(outlineFrom({ title: ' Report ', headings: [{ ...heading, extra: 1 }] })).toEqual({ title: 'Report', headings: [heading] });
  for (const wrong of [{}, { title: 1, headings: [] }, { title: 'a', headings: 'b' }, { title: 'a', headings: [null] }, { title: 'a', headings: [{ text: 'x'.repeat(201), level: 1 }] },
    { title: 'a', headings: [{ text: 'x', level: 9 }] }, { title: 'a', headings: Array(301).fill(heading) }]) expect(outlineFrom(wrong)).toBeNull();
  const place = { y: 40, path: [0, 2], heading: { text: 'Results', nth: 4, offset: -12 } };
  expect(placeFrom(place)).toEqual(place);
  expect(placeFrom({ ...place, heading: { ...place.heading, nth: -1 } })).toEqual({ ...place, heading: null });
  for (const wrong of [{}, { ...place, y: NaN }, { ...place, path: ['0'] }, { ...place, path: Array(101).fill(0) }]) expect(placeFrom(wrong)).toBeNull();
});
