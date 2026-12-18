// Флажок дизайн-системы: каждый <input type="checkbox"> в интерфейсе носит класс check (вид задаёт src/ui.css),
// своих accent-color в стилях нет
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const src = join(root, 'src');
const files = ext => readdirSync(src).filter(n => n.endsWith(ext));

test('у каждого флажка класс check', () => {
  const bad = [];
  for (const name of files('.jsx')) {
    const text = readFileSync(join(src, name), 'utf8');
    for (const m of text.matchAll(/<input\b[^>]*?(?:=>[^>]*?)*\/?>/gs)) {
      const tag = m[0];
      if (!/type=(["'])checkbox\1/.test(tag)) continue;
      if (!/className=(?:"[^"]*\bcheck\b[^"]*"|'[^']*\bcheck\b[^']*')/.test(tag)) {
        const line = text.slice(0, m.index).split('\n').length;
        bad.push(`src/${name}:${line}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test('в стилях нет accent-color', () => {
  const bad = [];
  for (const name of files('.css'))
    readFileSync(join(src, name), 'utf8')
      .split('\n')
      .forEach((l, i) => {
        if (/accent-color/.test(l)) bad.push(`src/${name}:${i + 1}`);
      });
  assert.deepEqual(bad, []);
});
