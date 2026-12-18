// Интерфейс решает кнопки только по правам из /api/me (src/access.js). Проверки по имени роли
// (auth.role === 'admin'), свойства isAdmin, прежние поля deal_access / task_access / contact_access / company_access и
// permissions больше нигде в src/ не встречаются
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : /\.(js|jsx)$/.test(name) ? [path] : [];
  });

const LEGACY = /\bisAdmin\b|\.role\s*[!=]==|\b(deal|task|contact|company)_access\b|\.permissions\b/;

test('в интерфейсе нет проверок по имени роли и прежним полям', () => {
  const found = [];
  for (const file of walk(join(root, 'src')))
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (LEGACY.test(line)) found.push(`${file.slice(root.length)}:${index + 1}: ${line.trim()}`);
      });
  assert.deepEqual(found, []);
});
