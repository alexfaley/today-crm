// Сторож главного файла браузера (скорость). До переделки при входе грузилось 794 КБ JS (243 КБ сжатых):
// в главном файле лежали словари английского и сербского, хотя русскому не нужен ни один. После — 537 КБ
// (167 КБ сжатых). Тест собирает приложение во временную папку и проверяет: JS, нужный до первого кадра (стартовый
// файл и всё, что он грузит сразу), не больше бюджета; словари — отдельными файлами; главный файл и его стили
// предзагружаются из index.html (vite.config.js, preloadMain). Бюджет вырос — вынесите редкое в отдельный файл
// экрана (src/screens.jsx) или в import() по требованию; поднимать бюджет — только с замером. docs/dev/performance.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = new URL('..', import.meta.url).pathname;
export const STARTUP_GZIP_KB = 185;

// классы, которые главный JS упоминает, но рисует только экран со своими стилями
const SHARED_CSS_OK = new Map([
  ['deal-tags', 'путь API /deal-tags в настройке тегов'],
  ['attachments', 'путь API /attachments'],
  ['reports', 'имя раздела; .reports рисует только Reports.jsx'],
  ['deal-field-order', 'путь API /deal-field-order'],
  ['deal-detail', 'querySelector в UndoToast.jsx'],
  ['qt', 'быстрые задачи рисует только TaskQuickActions.jsx'],
  ['qt-pop', 'имя в списке всплывающих (popup-behavior.js)'],
  // «Поддержать» (Donate.jsx), напоминания и окно сотрудника (Modal.jsx) с этими классами открываются только из настроек
  ['settings-body', 'настройки'],
  ['settings-card', 'настройки'],
  ['settings-card-title', 'настройки'],
  ['settings-form-row', 'настройки'],
  ['general-card', 'настройки'],
  ['user-password-reset', 'окно сотрудника — из настроек'],
  ['user-password-state', 'окно сотрудника — из настроек'],
]);

test('главный файл браузера: бюджет, словари отдельно, предзагрузка', () => {
  const out = mkdtempSync(join(tmpdir(), 'today-bundle-'));
  try {
    execFileSync(
      process.execPath,
      [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'],
      { cwd: root, stdio: 'pipe', env: { ...process.env, TODAY_CRM_BASE_PATH: '/' } },
    );
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    const assets = readdirSync(join(out, 'assets'));
    const entry = /<script type="module"[^>]*src="\/assets\/([^"]+\.js)"/.exec(html)?.[1];
    assert.ok(entry, 'в index.html нет стартового файла');
    const preloaded = [...html.matchAll(/rel="modulepreload"[^>]*href="\/assets\/([^"]+\.js)"/g)].map(m => m[1]);
    assert.ok(
      preloaded.some(f => f.startsWith('main-')),
      'главный файл не предзагружается: браузер ждал бы стартовый файл',
    );
    assert.ok(/rel="stylesheet"[^>]*href="\/assets\/main-[^"]+\.css"/.test(html), 'стили приложения не в <head>');

    // всё, что браузер грузит до первого кадра: стартовый, предзагруженные и их статические импорты
    const startup = new Set();
    const visit = file => {
      if (startup.has(file)) return;
      startup.add(file);
      const code = readFileSync(join(out, 'assets', file), 'utf8');
      for (const m of code.matchAll(/(?:^|[;}\n])\s*import\s*(?:[^'"()]*?from\s*)?["']\.\/([^"']+\.js)["']/g))
        visit(m[1]);
    };
    [entry, ...preloaded].forEach(visit);
    const gzipKb = [...startup].reduce((n, f) => n + gzipSync(readFileSync(join(out, 'assets', f))).length, 0) / 1024;
    assert.ok(
      gzipKb <= STARTUP_GZIP_KB,
      `JS до первого кадра ${gzipKb.toFixed(0)} КБ сжатых, бюджет ${STARTUP_GZIP_KB}: ${[...startup].join(', ')}`,
    );

    // общие стили — только в главном наборе. Стили экранов (src/screens.jsx) подключаются, когда экран
    // загружен: правило для того, что рисует главный файл (левая панель, доска, меню выбора, окно «Расскажите о нас»),
    // положенное туда, работает «через раз» — при перезагрузке значки разделов пару секунд были тёмными. Сторож: в
    // отдельно грузящихся стилях нет селектора, все классы которого встречаются в главном JS.
    const mainJs = assets
      .filter(f => f.startsWith('main-') && f.endsWith('.js'))
      .map(f => readFileSync(join(out, 'assets', f), 'utf8'))
      .join('\n');
    const inMain = cls => new RegExp(`(^|[^\\w-])${cls.replace(/-/g, '\\-')}(?![\\w-])`).test(mainJs);
    const shared = [];
    for (const file of assets.filter(f => f.endsWith('.css') && !f.startsWith('main-'))) {
      const css = readFileSync(join(out, 'assets', file), 'utf8').replace(
        /@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g,
        '',
      );
      for (const [, prelude] of css.matchAll(/([^{};]+)\{/g)) {
        if (prelude.trim().startsWith('@')) continue;
        for (const sel of prelude.split(',')) {
          const classes = [...new Set([...sel.matchAll(/\.([\w-]+)/g)].map(m => m[1]))];
          if (classes.length && classes.every(inMain) && !classes.some(c => SHARED_CSS_OK.has(c)))
            shared.push(`${file.replace(/-[\w]+\.css$/, '.css')}: ${sel.trim()}`);
        }
      }
    }
    assert.deepEqual(
      [...new Set(shared)],
      [],
      'правила для главного набора в отдельно грузящихся стилях: перенесите в src/style.css или стиль компонента из main.jsx',
    );

    // словари — свои файлы, и до первого кадра их нет: русскому интерфейсу они не нужны
    for (const lang of ['en', 'sr']) {
      assert.ok(
        assets.some(f => f.startsWith(`${lang}-`) && f.endsWith('.js')),
        `словарь ${lang} не отдельным файлом`,
      );
      assert.ok(![...startup].some(f => f.startsWith(`${lang}-`)), `словарь ${lang} грузится до первого кадра`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
