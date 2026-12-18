#!/usr/bin/env node
// today CRM: все ключи перевода из кода — t('…') и tr('…') — и сколько из них есть в словарях en и sr.
//   node scripts/i18n-keys.mjs            — сводка
//   node scripts/i18n-keys.mjs --missing en — ключи без перевода на английский (по одному на строку, JSON)
import { readFileSync, readdirSync } from 'node:fs';
import { parseSync, traverse } from '@babel/core';
import en from '../src/i18n/en.js';
import sr from '../src/i18n/sr.js';

// src — t('…') и tr('…'); сервер (отчёты «Директору») — L('…')
const SERVER_FILES = ['server/reports.js'];
export function collectKeys(dir = new URL('../src/', import.meta.url).pathname) {
  const keys = new Set();
  const root = new URL('../', import.meta.url).pathname;
  const list = [...readdirSync(dir).map(n => dir + n), ...SERVER_FILES.map(f => root + f)];
  for (const path of list) {
    const name = path.split('/').pop();
    if (!/\.(jsx?|mjs)$/.test(name) || name === 'i18n.js') continue;
    const code = readFileSync(path, 'utf8');
    if (!/\b(t|tr|L)\(/.test(code)) continue;
    const ast = parseSync(code, {
      filename: name,
      babelrc: false,
      configFile: false,
      sourceType: 'module',
      parserOpts: { plugins: ['jsx'] },
    });
    traverse(ast, {
      CallExpression(path) {
        const c = path.node.callee;
        if (!['t', 'tr', 'L'].includes(c.name)) return;
        const a = path.node.arguments[0];
        if (a?.type === 'StringLiteral') keys.add(a.value);
      },
    });
  }
  return [...keys].sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const keys = collectKeys();
  const at = process.argv.indexOf('--missing');
  if (at >= 0) {
    const dict = { en, sr }[process.argv[at + 1]];
    for (const k of keys) if (!dict[k]) console.log(JSON.stringify(k));
  } else
    console.log(`ключей ${keys.length}; en: ${keys.filter(k => en[k]).length}; sr: ${keys.filter(k => sr[k]).length}`);
}
