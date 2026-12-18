// today CRM: общее правило всплывающих окон — щелчок мимо и Esc закрывают окно.
// Свой обработчик «щелчка мимо» в компоненте не пишем: только useDismiss из src/use-dismiss.js.
// Сторож: прямой document/window.addEventListener('mousedown' | 'pointerdown') разрешён только в файлах ниже.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ALLOWED = {
  'use-dismiss.js': 'сам общий хук',
  'floating-panel.js': 'панель календаря: ещё закрывается прокруткой и сменой размера окна',
  'DealComposer.jsx': 'форма записи сворачивается щелчком мимо, только если пустая',
  'DealPage.jsx': 'шапка сделки: правка названия возвращает исходное, меню и панели причин — одним обработчиком',
  'board-drag.js': 'перетаскивание карточек, к окнам не относится',
  'popup-behavior.js': 'только запоминает, куда щёлкнули (меню открыто щелчком, фокус в него), ничего не закрывает',
  'deal-intent.js': 'карточка сделки заранее: по наведению и нажатию только загружает данные, ничего не закрывает',
};

test('щелчок мимо окна — только через useDismiss', () => {
  const dir = new URL('../src/', import.meta.url).pathname;
  const bad = readdirSync(dir)
    .filter(name => /\.(js|jsx)$/.test(name) && !ALLOWED[name])
    .filter(name => /addEventListener\(\s*['"](mousedown|pointerdown)['"]/.test(readFileSync(join(dir, name), 'utf8')));
  assert.deepEqual(bad, [], 'замените свой обработчик на useDismiss(open, onClose, ref) из src/use-dismiss.js');
});
