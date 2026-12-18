// Тестовые данные доступны только в Playwright. Подменяем ответы API, не добавляя режимы в CRM.
function createTelegramDemo() {
  const people = [
    ['Анна Миронова', 'demo_anna'],
    ['Илья Ветров', 'demo_ilya'],
    ['Мария Соколова', 'demo_maria'],
    ['Денис Климов', ''],
    ['Ольга Новикова', 'demo_olga'],
    ['Виктор Смирнов', 'demo_viktor'],
  ].map(([name, username], i) => ({ id: String(i + 1), name, username }));
  const groups = [
    { id: 'g41', name: 'Проект «Маяк»', username: '' },
    { id: 's42', name: 'Партнёры · Казань', username: 'demo_partners' },
  ];
  const chosenGroups = new Map();
  const selected = new Map([
    ['demo-1', null],
    ['demo-2', ['1', '3', '5']],
    ['demo-3', []],
    ['demo-4', ['2']],
  ]);
  const accounts = (names, prefix) =>
    names.map(([label, status], i) => {
      const account = prefix + (i + 1);
      const channel = (prefix === 'demo-' ? 'tg_personal_00' : 'telegram_00') + (i + 1);
      return { account, label, channel, status, selectedCount: selected.get(account)?.length ?? null };
    });
  const personal = accounts(
    [
      ['Алина · Продажи', 'online'],
      ['Максим · Поддержка', 'online'],
      ['Казань', 'offline'],
      ['Москва · Корпоративные клиенты', 'reauth'],
    ],
    'demo-',
  );
  const bot = accounts(
    [
      ['Запись · Бот', 'online'],
      ['Отзывы · Бот', 'offline'],
    ],
    'bot-',
  );
  async function request(fields, view) {
    if (view === 'selected')
      return personal.map(({ account }) => ({
        account,
        groups: groups.filter(group => chosenGroups.get(account)?.includes(group.id)),
        chats: people.filter(person => selected.get(account)?.includes(person.id)),
      }));
    const { action, account, policy, peers } = fields;
    if (action === 'groups')
      return { selected: chosenGroups.get(account) || [], items: groups, cursor: account, more: false };
    if (action === 'groupFilter') {
      const ids = peers.split(',').filter(Boolean);
      chosenGroups.set(account, ids);
      return { selectedCount: ids.length };
    }
    if (action === 'filter') {
      const ids = policy === 'all' ? null : peers.split(',').filter(Boolean);
      selected.set(account, ids);
      return { selectedCount: ids?.length ?? null };
    }
    if (action === 'history') return { count: 15 };
    return { selected: selected.get(account), items: people, cursor: account, more: false };
  }
  return { personal: { accounts: personal }, bot: { accounts: bot }, request, people };
}

// В примере нет идентификаторов сделок и заявок. Он не открывает реальные карточки и не отмечает сообщения прочитанными.
function demoDialogs({ personal, bot, people }) {
  const channels = [...personal.accounts, ...bot.accounts].map(item => ({
    code: item.channel,
    title: item.label,
    status: item.status,
  }));
  const samples = [
    ['Здравствуйте! Есть доставка до офиса?', 'Да, привезём завтра с 10 до 14. Вам удобно?', 'Да, подойдёт. Спасибо!'],
    ['Не могу открыть счёт. Можете прислать ещё раз?', 'Отправил копию на почту. Проверьте, пожалуйста.'],
    ['Добрый день! До скольких работает офис?', 'Сегодня до 19 часов.', 'Отлично, заеду к шести.'],
    ['Можно заказать 30 комплектов?', 'Да. Подготовим предложение для вашей компании.'],
    ['Хочу записаться на консультацию.', 'Свободно в четверг в 11 и в 15 часов.', 'Давайте в 15.'],
    ['Доставку уже получили?', 'Да, всё в порядке. Спасибо!'],
  ];
  const now = Date.now();
  const items = channels.map((account, i) => {
    const name = people[i].name;
    const messages = samples[i].map((body, j) => ({
      id: j + 1,
      kind: 'message',
      thread: account.code,
      seen_at: '2026-01-01 10:00:00',
      body,
      channel: account.code,
      peer: name,
      status: 'sent',
      direction: (i === 5 ? j === 0 : j === 1) ? 'outgoing' : 'incoming',
      created_at: new Date(now - (i * 13 + samples[i].length - j) * 60000).toISOString(),
    }));
    const last = messages.at(-1);
    return {
      id: account.code,
      chat_id: i + 1,
      thread: account.code,
      unseen: 0,
      channel: account.code,
      channel_title: account.title,
      name,
      messages,
      last_text: last.body,
      last_at: last.created_at,
      last_direction: last.direction,
      mine: i < 2,
    };
  });
  function list(query) {
    const params = new URLSearchParams(query);
    const filter = params.get('channel');
    const term = params.get('q')?.toLowerCase();
    return items.filter(
      item =>
        (!filter || item.channel === filter) &&
        (params.get('tab') !== 'mine' || item.mine) &&
        (params.get('tab') !== 'waiting' || item.last_direction === 'incoming') &&
        (!term ||
          item.name.toLowerCase().includes(term) ||
          item.messages.some(m => m.body.toLowerCase().includes(term))),
    );
  }
  return { channels, list };
}

export async function mockTelegram(page) {
  const settings = createTelegramDemo();
  const { channels, list } = demoDialogs(settings);
  await page.route('**/telegram/', async route => {
    const req = route.request(),
      view = req.headers()['x-telegram-view'];
    if (req.method() === 'GET' && view === 'settings')
      return route.fulfill({ json: { personal: { ...settings.personal, available: true }, bot: settings.bot } });
    const fields = Object.fromEntries(new URLSearchParams(req.postData() || ''));
    const json = await settings.request(fields, view);
    return route.fulfill({ json });
  });
  await page.route('**/api/me', async route => {
    const response = await route.fetch(),
      me = await response.json();
    return route.fulfill({
      response,
      json: { ...me, telegram_portal: true, theme: 'graphite', comms: { ...me.comms, channels } },
    });
  });
  await page.route('**/api/chats?*', route =>
    route.fulfill({ json: list(new URL(route.request().url()).search).map(row => ({ ...row, messages: undefined })) }),
  );
  await page.route('**/api/chats/*/communications?*', route => {
    const id = Number(new URL(route.request().url()).pathname.split('/')[3]);
    const messages = list('').find(row => row.chat_id === id).messages;
    return route.fulfill({ json: messages, headers: { 'X-Total-Count': String(messages.length) } });
  });
}
