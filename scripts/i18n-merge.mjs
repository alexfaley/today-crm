#!/usr/bin/env node
// today CRM: собрать переводы в словари. Вход — список ключей (JSON-массив русских строк) и файлы TSV
// «номер<TAB>английский<TAB>сербский». Пробелы по краям ключа переносятся в перевод сами. Уже переведённое
// в словарях остаётся; новое дописывается. Словари — src/i18n/en.js и src/i18n/sr.js, по алфавиту ключей.
//   node scripts/i18n-merge.mjs tmp/i18n/keys.json tmp/i18n/chunk-*.tsv
import { readFileSync, writeFileSync } from 'node:fs';
import en from '../src/i18n/en.js';
import sr from '../src/i18n/sr.js';

const [keysFile, ...chunks] = process.argv.slice(2);
const keys = JSON.parse(readFileSync(keysFile, 'utf8'));
const dicts = { en: { ...en }, sr: { ...sr } };
const edges = (key, text) => {
  const lead = key.match(/^\s*/)[0],
    trail = key.match(/\s*$/)[0];
  return lead + text.trim() + trail;
};
let added = 0;
for (const file of chunks)
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const [idx, e, s] = line.split('\t');
    const key = keys[Number(idx)];
    if (key == null || e == null || s == null) {
      console.error(`${file}: строка «${line.slice(0, 60)}» — нет ключа или перевода`);
      process.exitCode = 1;
      continue;
    }
    // перенос строки в TSV — \n
    dicts.en[key] = edges(key, e.replace(/\\n/g, '\n'));
    dicts.sr[key] = edges(key, s.replace(/\\n/g, '\n'));
    added++;
  }
const header = {
  en: '// today CRM: английский интерфейс. Ключ — русская строка, значение — перевод (src/i18n.js)',
  sr: '// today CRM: сербский интерфейс, латиница с č ć ž š đ. Ключ — русская строка, значение — перевод (src/i18n.js)',
};
for (const [lang, dict] of Object.entries(dicts)) {
  const body = Object.keys(dict)
    .sort((a, b) => a.localeCompare(b, 'ru'))
    .map(k => `  ${JSON.stringify(k)}: ${JSON.stringify(dict[k])},`)
    .join('\n');
  writeFileSync(new URL(`../src/i18n/${lang}.js`, import.meta.url), `${header[lang]}\nexport default {\n${body}\n};\n`);
}
console.log(`переводов в этом прогоне: ${added}`);
