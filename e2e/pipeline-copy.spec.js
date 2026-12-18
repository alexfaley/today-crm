// Копия воронки и массовое «Копировать в»: кнопка в строке меню «Сделки» у администратора
// и действие на доске в режиме массовых действий. Правила копии проверяют tests/deal-copy.test.js, здесь — экран.
// Копия воронки пересчитывает общий порядок воронок, поэтому тест идёт под замком порядка (exclusiveOrderTest).
import { test, exclusiveOrderTest, expect, uniqueName } from './fixtures.js';
import { WIDE, massActions } from './board.js';

const dealsOf = async (api, pipelineId) => {
  const page = await api.get(`/api/deals?pipeline_id=${pipelineId}&limit=200`);
  return page.items || page;
};

exclusiveOrderTest(
  '«Копировать» в строке воронки: окно, новая воронка, сделки на первом этапе',
  async ({ page, api }) => {
    const name = uniqueName('Копируемая');
    const source = await api.post('/api/pipelines', { name });
    const [first, second] = await api.get(`/api/stages?pipeline_id=${source.id}`);
    const deals = [uniqueName('Копия А'), uniqueName('Копия Б')];
    await api.createDeal(deals[0], first.id);
    await api.createDeal(deals[1], second.id);

    await page.goto('/');
    await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
    await page.locator('.pipeline-menu-row', { hasText: name }).first().hover();
    await page.getByRole('button', { name: `Копировать: ${name}` }).click();

    const dialog = page.getByRole('dialog', { name: `Копировать воронку «${name}»` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox')).toHaveValue(`${name} (копия)`);
    await expect(dialog).toContainText('Скопируются этапы и сделки: 2');
    await expect(dialog).toContainText(`первый этап «${first.name}»`);
    // копия открывается тем же сотрудникам, что исходная: галочка включена сразу
    await expect(
      dialog.getByRole('checkbox', { name: 'Открыть копию тем же сотрудникам, что исходную' }),
    ).toBeChecked();
    await dialog.getByRole('button', { name: 'Копировать', exact: true }).click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });

    const copy = (await api.pipelines()).find(p => p.name === `${name} (копия)`);
    expect(copy).toBeTruthy();
    const stages = await api.get(`/api/stages?pipeline_id=${copy.id}`);
    expect(stages.map(s => [s.name, s.kind])).toEqual(
      (await api.get(`/api/stages?pipeline_id=${source.id}`)).map(s => [s.name, s.kind]),
    );
    const copies = await dealsOf(api, copy.id);
    expect(copies.map(d => d.name).sort()).toEqual([...deals].sort());
    expect(new Set(copies.map(d => d.stage_id))).toEqual(new Set([stages[0].id]));
    // окно выбрало новую воронку: доска показывает копии
    await expect(page).toHaveURL(new RegExp(`pipeline=${copy.id}`));
  },
);

test('массовое «копировать в»: копии на выбранном этапе другой воронки у выбранного ответственного, исходные на месте', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const target = await api.post('/api/pipelines', { name: uniqueName('Куда копируем') });
  const [, targetSecond] = await api.get(`/api/stages?pipeline_id=${target.id}`);
  const name = uniqueName('Массовая копия');
  const deal = await api.createDeal(name, first.id);

  await page.goto(`/deals?pipeline=${first.pipeline_id}`);
  await massActions(page, name);
  await page.getByRole('checkbox', { name: `Выбрать сделку ${name}` }).check();
  await page.getByRole('button', { name: 'копировать в' }).click();
  const dialog = page.getByRole('dialog', { name: 'Копировать сделки' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Воронка', exact: true }).click();
  await page.getByRole('listbox', { name: 'Воронка' }).getByRole('option', { name: target.name, exact: true }).click();
  await dialog.getByRole('button', { name: 'Этап', exact: true }).click();
  await page
    .getByRole('listbox', { name: 'Этап' })
    .getByRole('option', { name: targetSecond.name, exact: true })
    .click();
  // ответственный за копии: по умолчанию «Как в исходной», выбираем первого сотрудника из списка
  const ownerButton = dialog.getByRole('button', { name: 'Ответственный за копии', exact: true });
  await expect(ownerButton).toContainText('Как в исходной');
  await ownerButton.click();
  const ownerOption = page.getByRole('listbox', { name: 'Ответственный за копии' }).getByRole('option').nth(1);
  const ownerName = (await ownerOption.textContent()).trim();
  await ownerOption.click();
  const ownerId = (await api.get('/api/users')).find(user => user.name === ownerName).id;
  await dialog.getByRole('button', { name: 'Копировать', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Скопировано сделок: 1')).toBeVisible();

  await expect
    .poll(async () => (await dealsOf(api, target.id)).map(d => [d.name, d.stage_id, d.owner_id]))
    .toEqual([[name, targetSecond.id, ownerId]]);
  expect((await api.deal(deal.id)).stage_id).toBe(first.id);
});

// предел копии воронки — 10 000 сделок: окно говорит об этом до нажатия и не даёт копировать.
// Число сделок в окне — count предпросмотра (GET …/copy-preview); здесь он подменён, чтобы не заводить 10 001 сделку
test('окно копии: сделок больше 10 000 — предупреждение и кнопка выключена', async ({ page, api }) => {
  const name = uniqueName('Слишком большая');
  const source = await api.post('/api/pipelines', { name });
  await page.route(new RegExp(`/api/pipelines/${source.id}/copy-preview\\?`), async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), count: 10001 } });
  });
  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await page.locator('.pipeline-menu-row', { hasText: name }).first().hover();
  await page.getByRole('button', { name: `Копировать: ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: `Копировать воронку «${name}»` });
  await expect(dialog.getByRole('alert')).toContainText('Сделок в воронке: 10');
  await expect(dialog.getByRole('alert')).toContainText('скопируйте сделки частями через «Копировать в»');
  await expect(dialog.getByRole('button', { name: 'Копировать', exact: true })).toBeDisabled();
});

// ответственный с «только назначенными воронками»: окно называет того, кто копию не увидит;
// галочка «Открыть копию тем же сотрудникам» снимает предупреждение для тех, кому назначена исходная
test('окно копии: кто из ответственных не увидит копию, галочка назначений', async ({ page, api }) => {
  const name = uniqueName('Назначенная');
  const source = await api.post('/api/pipelines', { name });
  const [first] = await api.get(`/api/stages?pipeline_id=${source.id}`);
  const role = await api.post('/api/roles', {
    name: uniqueName('Только назначенные'),
    kind: 'staff',
    deal_scope: 'own',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });
  const person = uniqueName('Назначенный');
  const user = await api.post('/api/users', {
    name: person,
    email: `${uniqueName('assigned').replace(/\W/g, '').toLowerCase()}@example.test`,
    password: 'assigned-password-1',
    role_id: role.id,
  });
  await api.createDeal(uniqueName('Сделка назначенного'), first.id, { owner_id: user.id });

  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await page.locator('.pipeline-menu-row', { hasText: name }).first().hover();
  await page.getByRole('button', { name: `Копировать: ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: `Копировать воронку «${name}»` });
  // исходная ему не назначена: копию он не увидит и с галочкой
  await expect(dialog.getByRole('alert')).toContainText(`Не увидят свои сделки в копии: ${person}`);
  // назначили исходную — с галочкой предупреждения нет, без галочки снова есть
  await api.patch(`/api/users/${user.id}`, { pipeline_ids: [source.id] });
  const box = dialog.getByRole('checkbox', { name: 'Открыть копию тем же сотрудникам, что исходную' });
  await box.uncheck();
  await expect(dialog.getByRole('alert')).toContainText(person);
  await box.check();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});
