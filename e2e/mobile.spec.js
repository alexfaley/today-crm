// Мобильная версия: на телефоне первый экран — «Мои задачи» с крупным
// поиском, сделки списком с этапами-фильтрами, карточка сделки с кнопками «Позвонить / Написать / Почта»;
// отчётов и настроек на телефоне нет.
import { test, expect, uniqueName, uniquePhone } from './fixtures.js';

test.use({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });

const HOUR = 36e5;
const at = hours => new Date(Date.now() + hours * HOUR).toISOString();

test('телефон: «Мои задачи» — трубка звонит контакту, задача ведёт в сделку', async ({ page, api }) => {
  const [first] = await api.stages();
  const phone = uniquePhone();
  const contact = await api.post('/api/contacts', { name: uniqueName('Клиент'), phone: phone.input });
  const name = uniqueName('Телефон');
  const deal = await api.createDeal(name, first.id, { contact_id: contact.id });
  await api.post('/api/tasks', { title: 'Перезвонить по КП', deal_id: deal.id, due_at: at(-3) });

  await page.goto('/tasks');
  await expect(page.getByRole('heading', { name: 'Мои задачи' })).toBeVisible();
  const row = page.locator('.m-task', { hasText: name });
  await expect(row).toHaveClass(/is-overdue/);
  await expect(row.getByRole('link', { name: /Позвонить/ })).toHaveAttribute('href', `tel:${phone.tel}`);
  await row.locator('.m-task-deal').click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}$`));

  // карточка: кнопки связи, вкладки телефона, задачи под полями
  await expect(page.locator('.phone-action.is-main')).toHaveAttribute('href', `tel:${phone.tel}`);
  await expect(page.locator('.detail-tabs')).toContainText('История');
  await expect(page.locator('.detail-tabs')).not.toContainText('Другие сделки');
  await expect(page.locator('.phone-tasks')).toContainText('Перезвонить по КП');
  await page.getByRole('button', { name: 'Написать', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Написать' })).toContainText('WhatsApp');
  await page.getByRole('button', { name: 'Закрыть' }).click();
  // «История» показывает ленту, на «Сделке» её нет
  await expect(page.locator('.timeline-scroll')).toBeHidden();
  await page
    .locator('.detail-tabs')
    .getByRole('button', { name: /История/ })
    .click();
  await expect(page.locator('.timeline-scroll')).toBeVisible();
});

test('телефон: поиск по всей базе находит контакт с трубкой', async ({ page, api }) => {
  const name = uniqueName('Искомый');
  const phone = uniquePhone();
  await api.post('/api/contacts', { name, phone: phone.input });
  await page.goto('/');
  await page.getByRole('button', { name: /Контакт, телефон, сделка/ }).click();
  await expect(page).toHaveURL(/\/search$/);
  await page.getByRole('searchbox', { name: 'Поиск по всей базе' }).fill(name);
  const hit = page.locator('.m-row', { hasText: name });
  await expect(hit.getByRole('link', { name: /Позвонить/ })).toHaveAttribute('href', `tel:${phone.tel}`);
});

test('телефон: сделки списком, этапы — фильтр с мультивыбором', async ({ page, api }) => {
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Мобильная') });
  const stages = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const a = uniqueName('Первая'),
    b = uniqueName('Вторая');
  await api.createDeal(a, stages[0].id);
  await api.createDeal(b, stages[1].id);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  const deals = page.locator('.m-deal');
  await expect(deals).toHaveCount(2);
  // по порядку этапов
  await expect(deals.first()).toContainText(a);
  const chip = n => page.locator('.m-chips').getByRole('button', { name: new RegExp(`^${stages[n].name}`) });
  await chip(1).click();
  await expect(chip(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(deals).toHaveCount(1);
  await expect(deals.first()).toContainText(b);
  await chip(0).click();
  await expect(deals).toHaveCount(2);
  await page.getByRole('button', { name: 'Все этапы' }).click();
  await expect(chip(0)).toHaveAttribute('aria-pressed', 'false');
  await expect(chip(1)).toHaveAttribute('aria-pressed', 'false');
  await expect(deals).toHaveCount(2);
});

test('телефон: отчётов и настроек нет, старая ссылка ведёт на первый экран', async ({ page }) => {
  await page.goto('/settings');
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.getByRole('heading', { name: 'Мой день' })).toBeVisible();
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  const nav = page.getByRole('navigation');
  await expect(nav.getByRole('link', { name: /^Задачи/ })).toBeVisible();
  await expect(nav.getByRole('link', { name: /^Отчёты/ })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: /^Настройки/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Выйти' })).toBeVisible();
});

test('телефон: карточка контакта — кнопки связи, задачи под полями, лента во вкладке «История»', async ({
  page,
  api,
}) => {
  const [phone, companyPhone] = [uniquePhone(), uniquePhone()];
  const email = `client-${phone.digits}@example.com`;
  const company = await api.post('/api/companies', { name: uniqueName('Компания'), phone: companyPhone.input });
  const person = uniqueName('Контакт');
  const contact = await api.post('/api/contacts', {
    name: person,
    phone: phone.input,
    email,
    position: 'Директор',
    company_id: company.id,
  });
  await api.post('/api/tasks', { title: 'Отправить договор', contact_id: contact.id, due_at: at(5) });
  await page.goto(`/contacts/${contact.id}`);
  await expect(page.locator('.phone-contact-line')).toContainText('Директор');
  await expect(page.locator('.phone-action.is-main')).toHaveAttribute('href', `tel:${phone.tel}`);
  await expect(page.getByRole('link', { name: 'Почта' })).toHaveAttribute('href', `mailto:${email}`);
  await expect(page.locator('.phone-tasks')).toContainText('Отправить договор');
  await expect(page.locator('.timeline-scroll')).toBeHidden();
  await expect(page.locator('.detail-tabs')).not.toContainText('Удалить');
  await page
    .locator('.detail-tabs')
    .getByRole('button', { name: /История/ })
    .click();
  await expect(page.locator('.timeline-scroll')).toBeVisible();
  await page
    .locator('.detail-tabs')
    .getByRole('button', { name: /Задачи/ })
    .click();
  await expect(page.locator('.deal-tasks-tab')).toContainText('Отправить договор');
  // «Удалить» и «Все поля» — в меню ⋯
  await page.getByRole('button', { name: 'Действия с контактом' }).click();
  await expect(page.getByRole('menu')).toContainText('Удалить');
  await expect(page.getByRole('menu')).toContainText('Все поля');

  // компания: звонок по её телефону, контакты под полями
  await page.goto(`/companies/${company.id}`);
  await expect(page.locator('.phone-action.is-main')).toHaveAttribute('href', `tel:${companyPhone.tel}`);
  await expect(page.locator('.entity-related')).toContainText(person);
  await expect(page.locator('.phone-action', { hasText: 'Почта' })).toHaveClass(/is-off/);
});

// «Скролл вниз не работает». Каждый экран телефона листается до самого низа.
test('телефон: экраны листаются вниз — задачи, сделки, карточки сделки и контакта', async ({ page, api }) => {
  await page.setViewportSize({ width: 393, height: 560 });
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Длинная') });
  const stages = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const contact = await api.post('/api/contacts', { name: uniqueName('Листаем'), phone: uniquePhone().input });
  const names = [];
  for (let i = 1; i <= 20; i++) {
    const name = uniqueName(`Сделка ${String(i).padStart(2, '0')}`);
    names.push(name);
    const deal = await api.createDeal(name, stages[0].id, { contact_id: contact.id });
    await api.post('/api/tasks', { title: `Задача ${i}`, deal_id: deal.id, due_at: at(-i) });
  }
  // листает тот предок, которого может прокрутить палец (overflow auto/scroll); hidden пальцем не листается
  const scrolled = async (path, last) => {
    await page.goto(path);
    await expect(last).toBeAttached();
    await expect
      .poll(
        () =>
          last.evaluate(el => {
            for (let box = el.parentElement; box; box = box.parentElement) {
              const scroller = box === document.body ? document.scrollingElement : box;
              const style = getComputedStyle(box);
              const canScroll =
                box === document.body ? style.overflowY !== 'hidden' : /(auto|scroll)/.test(style.overflowY);
              if (canScroll && scroller.scrollHeight > scroller.clientHeight + 1) {
                scroller.scrollTop = scroller.scrollHeight;
                break;
              }
            }
            const r = el.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= innerHeight;
          }),
        { message: path },
      )
      .toBe(true);
  };
  await scrolled('/tasks', page.locator('.m-task').last());
  await scrolled(`/deals?pipeline=${pipeline.id}`, page.locator('.m-deal').last());
  await scrolled(`/contacts/${contact.id}`, page.locator('.phone-tasks .open-task').last());
  const [first] = await api.get(`/api/deals?pipeline_id=${pipeline.id}&limit=1`).then(r => r.items || r);
  await scrolled(`/deals/${first.id}`, page.locator('.phone-tasks'));
});

// «При выборе тега и других всплывающих окон не надо увеличивать страницу». iPhone увеличивает
// страницу при фокусе на поле мельче 16 px — на телефоне все поля 16 px и крупнее.
test('телефон: поля ввода не мельче 16 px — страница не увеличивается при фокусе', async ({ page, api }) => {
  const smallFields = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('input, textarea, select, [contenteditable="true"]')]
        .filter(el => el.offsetParent && !['checkbox', 'radio', 'file', 'color', 'range'].includes(el.type))
        .filter(el => parseFloat(getComputedStyle(el).fontSize) < 16)
        .map(el => `${el.className} ${getComputedStyle(el).fontSize}`),
    );
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Шрифт'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await expect(page.locator('.phone-contact')).toBeVisible();
  expect(await smallFields()).toEqual([]);
  await page.goto('/deals');
  await page.getByRole('button', { name: 'Фильтры сделок' }).click();
  await expect(page.locator('.df-input').first()).toBeVisible();
  expect(await smallFields()).toEqual([]);
});

// «База» на телефоне открывала список компьютера — шапка не помещалась, фильтр и окно колонок
// наезжали друг на друга. Теперь свой список: «Контакты / Компании / Все», быстрые фильтры, трубка у строки.
test('телефон: «База» — контакты и компании списком, без колонок и массовых действий', async ({ page, api }) => {
  const phone = uniquePhone();
  const company = await api.post('/api/companies', { name: uniqueName('Фирма'), phone: uniquePhone().input });
  const person = uniqueName('Человек');
  await api.post('/api/contacts', { name: person, phone: phone.input, company_id: company.id });
  await page.goto('/contacts');
  const row = page.locator('.m-row', { hasText: person });
  await expect(row).toContainText(company.name);
  await expect(row.getByRole('link', { name: /Позвонить/ })).toHaveAttribute('href', `tel:${phone.tel}`);
  await expect(page.getByRole('button', { name: 'Настроить' })).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Компании' }).click();
  await expect(page).toHaveURL(/\/companies$/);
  await expect(page.locator('.m-row', { hasText: company.name })).toBeVisible();
  await page.getByRole('button', { name: 'Без сделок' }).click();
  await expect(page.getByRole('button', { name: 'Без сделок' })).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.m-row', { hasText: company.name }).click();
  await expect(page).toHaveURL(new RegExp(`/companies/${company.id}$`));
});

// «Надо придумать, как раскрывать красиво поле результат»; «при свайпе, когда открыто окно
// постановки задачи или примечания, оно должно сворачиваться»; «свайп у краёв срабатывает не сразу» (пружина iOS).
test('телефон: выполнение задачи — панель снизу; свайп сворачивает форму записи; без пружины', async ({
  page,
  api,
}) => {
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Панель'), first.id);
  await api.post('/api/tasks', { title: 'Отправить счёт', deal_id: deal.id, due_at: at(2) });
  await page.goto(`/deals/${deal.id}`);
  expect(await page.locator('main.main').evaluate(el => getComputedStyle(el).overscrollBehaviorY)).toBe('none');

  await page.locator('.phone-tasks').getByRole('button', { name: 'Выполнить' }).click();
  const sheet = page.getByRole('dialog', { name: 'Задача выполнена' });
  await expect(sheet).toContainText('Отправить счёт');
  await sheet.getByRole('textbox').fill('Счёт ушёл');
  await sheet.getByRole('button', { name: /Готово/ }).click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('.phone-tasks')).not.toContainText('Отправить счёт');

  const form = page.locator('form.deal-compose');
  await form.locator('.deal-compose-line-text').click();
  await expect(form).not.toHaveClass(/is-folded/);
  await form.getByRole('textbox', { name: 'Написать примечание' }).fill('Черновик примечания');
  // палец повёл страницу по полям сделки
  await page.locator('.deal-inline-fields').evaluate(el => {
    const touch = (type, y) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, 'touches', { value: [{ clientY: y }] });
      el.dispatchEvent(event);
    };
    touch('touchstart', 400);
    touch('touchmove', 340);
  });
  await expect(form).toHaveClass(/is-folded/);
  await expect(form.locator('.deal-compose-line-text')).toContainText('Черновик примечания');
});

// «Мой день» на телефоне: первый экран, пункт «today» первым в меню, «Мои задачи» остались в меню;
// строка итога, вкладки, трубка, «→ Завтра» и «Сделано» — тот же «Мой день», что на компьютере
test('телефон: «Мой день» первым экраном — вкладки, трубка, «→ Завтра», меню', async ({ page, api }) => {
  const [first] = await api.stages();
  const phone = uniquePhone();
  const contact = await api.post('/api/contacts', { name: uniqueName('Клиент дня'), phone: phone.input });
  const name = uniqueName('День');
  const deal = await api.createDeal(name, first.id, { contact_id: contact.id });
  await api.post('/api/tasks', { title: 'Перезвонить по счёту', deal_id: deal.id, due_at: at(-26) });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Мой день' })).toBeVisible();
  await expect(page.locator('.rd-phone-sum')).toContainText('выполнено');
  await page.getByRole('tab', { name: /^Просрочено/ }).click();
  const row = page.locator('.rd-item', { hasText: name });
  await expect(row.getByRole('link', { name: /Позвонить/ })).toHaveAttribute('href', `tel:${phone.tel}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await row.getByRole('button', { name: '→ Завтра' }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /^Сделано/ })).toBeVisible();

  await page.getByRole('button', { name: 'Открыть меню' }).click();
  const nav = page.getByRole('navigation');
  await expect(nav.getByRole('link', { name: /^today/ })).toHaveClass(/active/);
  await nav.getByRole('link', { name: /^Задачи/ }).click();
  await expect(page.getByRole('heading', { name: 'Мои задачи' })).toBeVisible();
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  await nav.getByRole('link', { name: /^today/ }).click();
  await expect(page).toHaveURL(/\/today$/);
});
