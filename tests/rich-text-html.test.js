// Безопасность вывода текста: RichText вставляет HTML, поэтому всё введённое человеком экранируется, а теги — только
// наши (div, br, ul, li, b, i). Попытки вставить скрипт, обработчик события или ссылку остаются текстом.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineHtml, plainText, toHtml, toMarkdown } from '../src/rich-text-html.js';

const ALLOWED = new Set(['div', 'br', 'ul', 'li', 'b', 'i']);
const tags = html =>
  [...html.matchAll(/<\/?([a-z0-9]+)([^>]*)>/gi)].map(m => ({ name: m[1].toLowerCase(), rest: m[2] }));

const attacks = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '"><svg onload=alert(1)>',
  "'><iframe src=javascript:alert(1)>",
  '**<b onclick=alert(1)>жирный</b>**',
  '_<i style="x:expression(alert(1))">курсив</i>_',
  '• <a href="javascript:alert(1)">пункт</a>',
  '&lt;script&gt;alert(1)&lt;/script&gt;',
  '<<script>script>alert(1)<</script>/script>',
  '**a** <style>*{}</style> _b_',
];

test('введённый HTML остаётся текстом: только наши теги и без атрибутов', () => {
  for (const text of attacks) {
    const html = toHtml(text);
    for (const tag of tags(html)) {
      assert.ok(ALLOWED.has(tag.name), `чужой тег <${tag.name}> из «${text}»: ${html}`);
      assert.equal(tag.rest.trim(), '', `атрибут у <${tag.name}> из «${text}»: ${html}`);
    }
    assert.doesNotMatch(html, /<(script|img|svg|iframe|a|style)\b/i, text);
  }
});

test('пометки работают, текст между ними экранирован', () => {
  assert.equal(toHtml('**жирный** и _курсив_'), '<div><b>жирный</b> и <i>курсив</i></div>');
  assert.equal(toHtml('• один\n• два'), '<ul><li>один</li><li>два</li></ul>');
  assert.equal(toHtml('a < b & "c"'), '<div>a &lt; b &amp; &quot;c&quot;</div>');
  assert.equal(toHtml(''), '<div><br></div>');
});

// Строка задачи в списках (inlineHtml) и текст без пометок для подсказок (plainText), final-fix-findings.md п. 1
test('inlineHtml: одна строка, жирный и курсив, пустые строки выпадают, «• » остаётся', () => {
  assert.equal(inlineHtml('**Важно** позвонить'), '<b>Важно</b> позвонить');
  assert.equal(inlineHtml('**a**\n\n• один\n• _два_'), '<b>a</b> • один • <i>два</i>');
  assert.equal(inlineHtml(''), '');
  assert.equal(inlineHtml(null), '');
  for (const text of attacks) {
    const html = inlineHtml(text);
    for (const tag of tags(html)) {
      assert.ok(['b', 'i'].includes(tag.name), `чужой тег <${tag.name}> из «${text}»: ${html}`);
      assert.equal(tag.rest.trim(), '', `атрибут у <${tag.name}> из «${text}»: ${html}`);
    }
  }
});

test('plainText: без ** и _…_, остальное как было', () => {
  assert.equal(plainText('**Важно** позвонить и _уточнить_'), 'Важно позвонить и уточнить');
  assert.equal(plainText('a\n• b'), 'a\n• b');
  assert.equal(plainText('snake_case_name'), 'snake_case_name');
  assert.equal(plainText(undefined), '');
});

// toMarkdown без браузера: маленький разбор HTML поля (наши теги и то, что вставляет contentEditable) в дерево узлов
const decode = s =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
function parse(html) {
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [], children: [], getAttribute: () => null };
  const stack = [root];
  for (const [, close, name, attrs, text] of html.matchAll(/<(\/?)([a-z]+)([^>]*)>|([^<]+)/gi)) {
    const top = stack[stack.length - 1];
    if (text !== undefined) {
      top.childNodes.push({ nodeType: 3, nodeValue: decode(text) });
      continue;
    }
    if (close) {
      stack.pop();
      continue;
    }
    const style = /style="([^"]*)"/.exec(attrs)?.[1] || null;
    const el = {
      nodeType: 1,
      tagName: name.toUpperCase(),
      childNodes: [],
      children: [],
      getAttribute: a => (a === 'style' ? style : null),
    };
    top.childNodes.push(el);
    top.children.push(el);
    if (el.tagName !== 'BR') stack.push(el);
  }
  return root;
}
const roundTrip = text => toMarkdown(parse(toHtml(text)));

test('toMarkdown(toHtml(текст)) возвращает тот же текст, пустые строки не удваиваются', () => {
  const samples = [
    'a\nb',
    'a\n\nb',
    'a\n\n\nb',
    '• x\n\n• y',
    '**Важно** позвонить\n• первый пункт\n• второй _пункт_\n\nконец',
    '**a** и _b_',
    'a < b & "c"',
    'одна строка',
    '',
  ];
  for (const text of samples) {
    let current = text;
    for (let i = 0; i < 3; i++) current = roundTrip(current);
    assert.equal(current, text, JSON.stringify(text));
  }
});

test('toMarkdown: то, что набирает Chromium', () => {
  // «a», Enter, Enter, «b» в пустом поле
  assert.equal(toMarkdown(parse('a<div><br></div><div>b</div>')), 'a\n\nb');
  // Cmd+B посреди строки
  assert.equal(toMarkdown(parse('<b>Жирно</b>&nbsp;и обычный')), '**Жирно** и обычный');
  assert.equal(toMarkdown(parse('<span style="font-weight: 700;">x</span> y')), '**x** y');
  // пустой блок без <br> — тоже пустая строка
  assert.equal(toMarkdown(parse('<div>a</div><div></div><div>b</div>')), 'a\n\nb');
});
