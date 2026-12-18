// Текст на цвете этапа или тега: выбирается по самому фону, в обеих темах читается.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_COLORS, inkOn, luminance } from '../src/color-palette.js';

const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

test('текст на любом цвете палитры — тёмный или белый, контраст не ниже 4,2:1', () => {
  const weak = ALL_COLORS.filter(color => {
    const ink = inkOn(color) === 'var(--dark-side)' ? luminance('#18191a') : 1;
    return contrast(luminance(color), ink) < 4.2;
  });
  assert.deepEqual(weak, []);
  assert.equal(inkOn('#fffeb2'), 'var(--dark-side)');
  assert.equal(inkOn('#3d7be0'), 'var(--dark-side)');
  assert.equal(inkOn('#5f6368'), 'var(--text-inverse)');
  assert.equal(inkOn('var(--accent-soft)'), 'var(--text)');
});
