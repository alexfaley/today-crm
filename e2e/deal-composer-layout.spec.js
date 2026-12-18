// Строка ввода в карточке сделки: вкладки, строка срока и рамка поля — по одним краям; «×» в строке вкладок, край
// значка на правом краю поля; скрепка и кнопка отправки — внутри рамки, справа внизу. У примечания кнопки
// оформления — в конце строки вкладок; у звонка, письма и сообщения направление и тема — в строке кнопок.
import { test, expect, uniqueName } from './fixtures.js';

const near = (actual, expected, what) =>
  expect(Math.abs(actual - expected), `${what}: ${actual} ≠ ${expected}`).toBeLessThanOrEqual(0.5);

async function openDeal(page, api, { width = 1280, narrow = false } = {}) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Строка ввода'), stage.id);
  await page.setViewportSize({ width, height: 860 });
  await page.goto(`/deals/${deal.id}`);
  if (narrow) {
    // разделитель карточки утянут вправо: колонка ленты около 520 px
    const separator = page.getByRole('separator', { name: 'Ширина данных карточки' });
    await separator.focus();
    for (let i = 0; i < 11; i++) await separator.press('ArrowRight');
    await expect(separator).toHaveAttribute('aria-valuenow', '640');
  }
  return deal;
}

async function openComposer(page, tab) {
  if (tab === 'Задача') await page.getByRole('button', { name: 'Поставить задачу', exact: true }).click();
  else await page.locator('.deal-compose-line-text').click();
  await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('form.deal-compose')).not.toHaveClass(/is-moving|is-folded/);
}

// края строки вкладок, строки срока, панели кнопок, рамки поля, кнопки отправки и скрепки
const measure = (page, submitName) =>
  page.evaluate(submitName => {
    const form = document.querySelector('form.deal-compose');
    const box = el => el && el.getBoundingClientRect().toJSON();
    const q = s => form.querySelector(s);
    const buttons = [...form.querySelectorAll('.rich-toolbar-buttons > *')];
    const submit = [...form.querySelectorAll('button')].find(b => b.textContent.trim() === submitName);
    const editable = q('.rich-editable');
    const style = getComputedStyle(editable);
    return {
      tabs: box(q('.deal-compose-tabs') || q('.deal-compose-modes')),
      toolbarInTabs: !!q('.deal-compose-tabs .rich-toolbar'),
      subject: box(q('.compose-subject')),
      toolbar: box(q('.rich-toolbar')),
      lead: box(q('.task-inline-meta > *')),
      lastButton: box(buttons.at(-1)),
      frame: box(q('.rich-editable-wrap')),
      submit: box(submit),
      clip: box(q('.task-attach-inline')),
      cross: box(q('.task-cancel-icon svg')),
      textLeft: editable.getBoundingClientRect().x + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
      boxes: [...form.querySelectorAll('.ck-box')].map(b => b.getBoundingClientRect().x),
      itemCrosses: [...form.querySelectorAll('button.ck-x svg')].map(s => s.getBoundingClientRect().right),
      tabFont: getComputedStyle(q('[role=tab]')).fontSize,
      textFont: style.fontSize,
      itemFont: q('.ck-row') && getComputedStyle(q('.ck-row')).fontSize,
    };
  }, submitName);

function expectGrid(m, { task, note = false }) {
  // левый край один: строка вкладок, строка срока (панель), рамка поля
  near(m.tabs.left, m.frame.left, 'левый край вкладок');
  // примечание: кнопки оформления — в строке вкладок, отдельной строки над полем нет
  expect(m.toolbarInTabs, 'кнопки оформления в строке вкладок').toBe(note);
  if (note) expect(m.toolbar.bottom, 'кнопки не ниже строки вкладок').toBeLessThanOrEqual(m.tabs.bottom + 0.5);
  else near(m.toolbar.left, m.frame.left, 'левый край строки срока');
  if (task) near(m.lead.left, m.frame.left, 'левый край кнопки срока');
  // правый край один: строка вкладок, последняя кнопка панели, рамка
  near(m.tabs.right, m.frame.right, 'правый край вкладок');
  near(m.lastButton.right, m.frame.right, 'правый край последней кнопки панели');
  if (task) near(m.cross.right, m.frame.right, 'правый край значка «×»');
  // кнопка отправки и скрепка — внутри рамки, справа внизу
  for (const [name, b] of [
    ['кнопка отправки', m.submit],
    ['скрепка', m.clip],
  ]) {
    expect(b.left, `${name} внутри рамки слева`).toBeGreaterThan(m.frame.left);
    expect(b.top, `${name} внутри рамки сверху`).toBeGreaterThan(m.frame.top);
    expect(b.bottom, `${name} внутри рамки снизу`).toBeLessThan(m.frame.bottom);
    near(b.height, 28, `высота: ${name}`);
  }
  expect(m.clip.right, 'скрепка перед кнопкой отправки').toBeLessThanOrEqual(m.submit.left);
  near(m.submit.right, m.frame.right - 1 - 8, 'правый край кнопки отправки');
  near(m.submit.bottom, m.frame.bottom - 1 - 8, 'нижний край кнопки отправки');
  expect(m.tabFont).toBe('16px');
  expect(m.textFont).toBe('14px');
}

for (const narrow of [false, true])
  for (const [tab, submit] of [
    ['Задача', 'Поставить'],
    ['Примечание', 'Добавить'],
  ])
    test(`${narrow ? 'колонка ленты около 520 px' : 'окно 1280'}, «${tab}»: всё по краям поля, отправка и скрепка внутри`, async ({
      page,
      api,
    }) => {
      await openDeal(page, api, { narrow });
      await openComposer(page, tab);
      const m = await measure(page, submit);
      if (narrow) expect(m.frame.width).toBeLessThan(560);
      expectGrid(m, { task: tab === 'Задача', note: tab === 'Примечание' });
    });

for (const [tab, subject] of [
  ['Звонок', false],
  ['Письмо', true],
])
  test(`окно 1280, «${tab}»: направление${subject ? ', тема' : ''} и кнопки оформления — одной строкой над полем`, async ({
    page,
    api,
  }) => {
    await openDeal(page, api);
    await openComposer(page, 'Примечание');
    await page.getByRole('tab', { name: tab, exact: true }).click();
    const toolbar = page.getByRole('toolbar', { name: 'Оформление текста' });
    await expect(toolbar.getByRole('button', { name: 'Направление коммуникации' })).toHaveText(/Исходящее/);
    await expect(page.getByRole('textbox', { name: 'Тема письма' })).toHaveCount(subject ? 1 : 0);
    const m = await measure(page, 'Записать');
    expectGrid(m, { task: false });
    near(m.lead.left, m.frame.left, 'левый край направления');
    // одна строка: всё в панели по высоте кнопок, панель сразу под вкладками
    near(m.toolbar.height, m.lastButton.height, 'высота строки направления и кнопок');
    if (subject) {
      near(m.subject.height, m.lastButton.height, 'высота поля темы');
      expect(m.subject.right, 'тема левее кнопок').toBeLessThan(m.lastButton.left);
    }
  });

test('с чек-листом: квадраты на линии текста, крестики пунктов по правому краю «Поставить»', async ({ page, api }) => {
  await openDeal(page, api);
  await openComposer(page, 'Задача');
  await page.getByRole('textbox', { name: 'Что нужно сделать' }).fill('Собрать КП для ресторана');
  await page
    .getByRole('toolbar', { name: 'Оформление текста' })
    .getByRole('button', { name: 'Чек-лист', exact: true })
    .click();
  const item = page.getByRole('textbox', { name: 'Новый пункт' });
  for (const text of ['Цены от поставщика', 'Фото зала', 'Условия доставки']) {
    await item.fill(text);
    await item.press('Enter');
  }
  const m = await measure(page, 'Поставить');
  expectGrid(m, { task: true });
  expect(m.boxes).toHaveLength(4); // три пункта и «+»
  for (const x of m.boxes) near(x, m.textLeft, 'квадрат пункта на линии текста');
  expect(m.itemCrosses).toHaveLength(3);
  for (const right of m.itemCrosses) near(right, m.submit.right, 'крестик пункта по правому краю «Поставить»');
  expect(m.itemFont).toBe('14px');
});

// до 760 px — прежняя раскладка (как на main adf38f2): скрепка в углу поля, под полем «×» и широкая кнопка отправки
test('ширина окна 375: прежняя раскладка — «×» и широкая «Поставить» под полем, скрепка в углу поля', async ({
  page,
  api,
}) => {
  await openDeal(page, api, { width: 375 });
  await openComposer(page, 'Задача');
  const form = page.locator('form.deal-compose');
  const submit = form.locator('.deal-compose-entry > .btn-primary');
  await expect(submit).toHaveText('Поставить');
  await expect(form.locator('.deal-compose-entry > .task-cancel-icon')).toHaveCount(1);
  await expect(form.locator('.deal-compose-tabs .task-cancel-icon')).toHaveCount(0);
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeVisible();
  const m = await page.evaluate(() => {
    const box = s =>
      document
        .querySelector('.deal-compose ' + s)
        .getBoundingClientRect()
        .toJSON();
    return {
      frame: box('.rich-editable-wrap'),
      submit: box('.deal-compose-entry > .btn-primary'),
      cross: box('.deal-compose-entry > .task-cancel-icon'),
      clip: box('.task-attach-inline'),
      viewport: innerWidth,
      scroll: document.documentElement.scrollWidth,
    };
  });
  expect(m.frame.left).toBeGreaterThanOrEqual(0);
  expect(m.frame.right).toBeLessThanOrEqual(m.viewport);
  expect(m.scroll).toBeLessThanOrEqual(m.viewport);
  near(m.frame.height, 64, 'высота поля');
  // под полем: «×» слева, кнопка — на всю оставшуюся ширину
  expect(m.submit.top).toBeGreaterThanOrEqual(m.frame.bottom);
  expect(m.cross.top).toBeGreaterThanOrEqual(m.frame.bottom);
  expect(m.cross.right).toBeLessThanOrEqual(m.submit.left);
  expect(m.submit.width).toBeGreaterThan(m.frame.width - m.cross.width - 16);
  near(m.submit.right, m.frame.right, 'правый край кнопки');
  // скрепка — в правом нижнем углу поля
  expect(m.clip.right).toBeLessThanOrEqual(m.frame.right);
  expect(m.clip.bottom).toBeLessThanOrEqual(m.frame.bottom);
  expect(m.frame.right - m.clip.right).toBeLessThan(16);
  expect(m.frame.bottom - m.clip.bottom).toBeLessThan(16);
});
