import { test, expect, uniqueName } from './fixtures.js';
import { card } from './board.js';

test('фильтр по названию и этапу, сохранение, переименование и удаление', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const key = uniqueName('Фильтр');
  await api.createDeal(`${key} А`, first.id);
  await api.createDeal(`${key} Б`, second.id);
  await page.goto('/');
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });

  await page.getByRole('button', { name: 'Открыть фильтр' }).click();
  await panel.getByLabel('Название сделки').fill(key);
  await panel.getByRole('button', { name: /^Этапы:/ }).click();
  const stageList = panel.getByRole('listbox', { name: 'Этапы' });
  // «Все значения»: галочки стоят на каждом пункте; сняли «Все» — пусто, выбираем по одному
  await expect(stageList.getByRole('option', { name: second.name })).toHaveAttribute('aria-selected', 'true');
  await stageList.getByRole('button', { name: 'Все значения' }).click();
  await expect(stageList.getByRole('option', { name: second.name })).toHaveAttribute('aria-selected', 'false');
  await stageList.getByRole('option', { name: second.name }).click();
  await expect(panel.getByRole('button', { name: `Этапы: ${second.name}` })).toBeVisible();
  await panel.getByRole('button', { name: 'Готово' }).click();
  await expect(card(page, `${key} Б`)).toBeVisible();
  await expect(card(page, `${key} А`)).toHaveCount(0);

  const saved = uniqueName('Мой фильтр'),
    renamed = uniqueName('Переименован');
  await expect(page.getByRole('button', { name: 'Открыть фильтр, условий: 2' })).toBeVisible();
  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  await panel.getByRole('button', { name: 'Сохранить фильтр' }).click();
  await panel.getByLabel('Название нового фильтра').fill(saved);
  await panel.getByRole('button', { name: 'Сохранить', exact: true }).click();
  // сохранение применяет фильтр и закрывает панель
  await expect(panel).toBeHidden();
  await expect(card(page, `${key} А`)).toHaveCount(0);
  const presets = panel.getByRole('navigation', { name: 'Быстрые фильтры' });

  // сохранённый фильтр живёт на сервере: после перезагрузки он на месте и снова отбирает сделки
  await page.reload();
  // сначала доска загрузилась (карточка «Б» видна при любом фильтре): под нагрузкой всего набора тестов щелчок
  // до загрузки доски иногда не открывал панель фильтра
  await expect(card(page, `${key} Б`)).toBeVisible();
  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  await panel.getByRole('button', { name: 'Сбросить' }).click();
  await expect(card(page, `${key} А`)).toBeVisible();
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();
  await presets.getByRole('button', { name: saved, exact: true }).click();
  await expect(card(page, `${key} А`)).toHaveCount(0);
  await expect(card(page, `${key} Б`)).toBeVisible();

  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  await presets.getByRole('button', { name: `Переименовать фильтр ${saved}` }).click();
  await presets.getByLabel('Новое название фильтра').fill(renamed);
  await presets.getByLabel('Новое название фильтра').press('Enter');
  await expect(presets.getByRole('button', { name: renamed, exact: true })).toBeVisible();
  expect((await api.get('/api/me/deal-filters')).map(item => item.name)).toContain(renamed);

  await presets.getByRole('button', { name: `Удалить фильтр ${renamed}` }).click();
  await expect(presets.getByRole('button', { name: renamed, exact: true })).toHaveCount(0);
  expect((await api.get('/api/me/deal-filters')).map(item => item.name)).not.toContain(renamed);
});

// В «Все сделки» не хватало фильтра по воронкам; внутри одной воронки поля нет
test('«Все сделки»: фильтр по воронкам', async ({ page, api }) => {
  const key = uniqueName('Воронки фильтр');
  const [firstStage] = await api.stages();
  const other = await api.post('/api/pipelines', { name: uniqueName('Другая воронка') });
  const [otherStage] = await api.get(`/api/stages?pipeline_id=${other.id}`);
  await api.createDeal(`${key} своя`, firstStage.id);
  await api.createDeal(`${key} другая`, otherStage.id);
  await page.goto('/deals/all');
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();
  await panel.getByLabel('Название сделки').fill(key);
  await panel.getByRole('button', { name: /^Воронки:/ }).click();
  const list = panel.getByRole('listbox', { name: 'Воронки' });
  await list.getByRole('button', { name: 'Все значения' }).click();
  await list.getByRole('option', { name: other.name }).click();
  await expect(panel.getByRole('button', { name: `Воронки: ${other.name}` })).toBeVisible();
  await panel.getByRole('button', { name: 'Готово' }).click();
  await expect(page.getByText(`${key} другая`).first()).toBeVisible();
  await expect(page.getByText(`${key} своя`)).toHaveCount(0);

  // в одной воронке поля нет
  await page.goto('/');
  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  await expect(panel.getByRole('button', { name: /^Воронки:/ })).toHaveCount(0);
});

// В «Все сделки» этапы — выбранных воронок; не выбрана ни одна — этапы всех, с именем воронки
test('«Все сделки»: этапы в фильтре — по выбранным воронкам', async ({ page, api }) => {
  const other = await api.post('/api/pipelines', { name: uniqueName('Этапы воронки') });
  const otherStages = await api.get(`/api/stages?pipeline_id=${other.id}`);
  const [firstStage] = await api.stages();
  await page.goto('/deals/all');
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();

  // воронки не выбраны — этапы всех, с именем воронки
  await panel.getByRole('button', { name: /^Этапы:/ }).click();
  const stageList = panel.getByRole('listbox', { name: 'Этапы' });
  await expect(stageList.getByRole('option', { name: `${other.name} · ${otherStages[0].name}` })).toBeVisible();
  await panel.getByRole('button', { name: /^Этапы:/ }).click();

  // выбрали одну воронку — только её этапы, без имени воронки
  await panel.getByRole('button', { name: /^Воронки:/ }).click();
  const pipeList = panel.getByRole('listbox', { name: 'Воронки' });
  await pipeList.getByRole('button', { name: 'Все значения' }).click();
  await pipeList.getByRole('option', { name: other.name }).click();
  await panel.getByRole('button', { name: /^Воронки:/ }).click(); // список воронок закрыт, иначе он над «Этапами»
  await panel.getByRole('button', { name: /^Этапы:/ }).click();
  await expect(stageList.getByRole('option')).toHaveText(otherStages.map(s => s.name));
  await expect(stageList.getByRole('option', { name: firstStage.name, exact: true })).toHaveCount(
    otherStages.some(s => s.name === firstStage.name) ? 1 : 0,
  );

  // плашка в строке поиска — с именем этапа выбранной воронки
  await stageList.getByRole('button', { name: 'Все значения' }).click();
  await stageList.getByRole('option', { name: otherStages[1].name }).click();
  await expect(page.locator('.search-chips')).toContainText(`Этапы: ${otherStages[1].name}`);
});

// «Управление тегами» и «Внешний вид карточки» грузятся по кнопке отдельными файлами (запас бюджета главного файла):
// окна открываются, палитра цвета тегов на месте
test('окна по кнопке: «Управление» тегами и «Внешний вид карточки» открываются', async ({ page }) => {
  await page.goto('/deals');
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await panel.getByRole('button', { name: 'Управление' }).click();
  const tags = page.getByRole('dialog', { name: 'Теги сделок' });
  await expect(tags).toBeVisible();
  await tags.getByRole('button', { name: 'Закрыть' }).click();
  await expect(tags).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Внешний вид карточки' }).click();
  const layout = page.getByRole('region', { name: 'Внешний вид карточки' });
  await expect(layout).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть настройку карточки' }).click();
  await expect(layout).toHaveCount(0);
});
