// today CRM: что делает виртуальный менеджер в нагрузочном тесте. Каждое действие — запросы, как у экрана CRM.
// Веса — доля действия в обычной работе: чаще всего доска, карточка сделки и задачи.

// номера сделок из ответа доски: колонки этапов, в каждой карточки
export const dealIds = board => (board?.stages || []).flatMap(stage => (stage.items || []).map(deal => deal.id));

const day = ms => new Date(ms).toISOString().slice(0, 10);
const period = days => `from=${day(Date.now() - days * 86400000)}&to=${day(Date.now())}`;
const pick = (list, rnd) => list[Math.floor(rnd() * list.length)];
const words = ['Сделка', 'Кедр', 'Маяк', 'Орлов', 'Анна', 'Север', 'Квант', '+7 (91', 'Гранит'];

export const ACTIONS = [
  {
    name: 'board',
    weight: 20,
    run: async (u, rnd) => {
      u.pipeline = pick(u.pipelines, rnd);
      const board = await u.call('board', `/api/deals/board?pipeline_id=${u.pipeline}&per=50`);
      // только карточки сделок: у колонок доски свой id — номер этапа (прежний сбор всех id брал и его,
      // и запросы «к сделке» по номеру этапа давали 403 «Нет доступа к сделке»)
      if (board) u.deals = dealIds(board).slice(0, 200);
    },
  },
  {
    name: 'search',
    weight: 10,
    run: (u, rnd) => u.call('search', `/api/search?q=${encodeURIComponent(pick(words, rnd))}`),
  },
  {
    name: 'deal',
    weight: 20,
    run: async (u, rnd) => {
      if (!u.deals.length) return;
      const id = pick(u.deals, rnd);
      await u.call('deal', `/api/deals/${id}`);
      await u.call('deal_activity', `/api/deals/${id}/activity`);
    },
  },
  {
    name: 'tasks',
    weight: 15,
    run: async (u, rnd) => {
      const state = pick(['open', 'overdue', 'open'], rnd);
      const list = await u.call('tasks', `/api/tasks?state=${state}&owner=${u.id}`);
      if (list) u.tasks = (list.items ?? list).map(task => task.id).slice(0, 100);
    },
  },
  {
    name: 'task_done',
    weight: 5,
    run: async (u, rnd) => {
      if (!u.tasks.length) return;
      const id = u.tasks.splice(Math.floor(rnd() * u.tasks.length), 1)[0];
      await u.call('task_done', `/api/tasks/${id}`, 'PATCH', { completed: true, result: 'Сделано' });
    },
  },
  {
    name: 'task_new',
    weight: 5,
    run: (u, rnd) =>
      u.deals.length
        ? u.call('task_new', '/api/tasks', 'POST', {
            title: 'Перезвонить',
            task_type: 'Связаться',
            deal_id: pick(u.deals, rnd),
            due_at: new Date(Date.now() + 86400000).toISOString(),
          })
        : null,
  },
  {
    name: 'stage',
    weight: 5,
    run: async (u, rnd) => {
      if (!u.deals.length || !u.stages[u.pipeline]?.length) return;
      await u.call('stage', `/api/deals/${pick(u.deals, rnd)}`, 'PATCH', {
        stage_id: pick(u.stages[u.pipeline], rnd),
      });
    },
  },
  {
    name: 'note',
    weight: 5,
    run: (u, rnd) =>
      u.deals.length
        ? u.call('note', `/api/deals/${pick(u.deals, rnd)}/notes`, 'POST', { body: 'Созвонились, ждём ответа' })
        : null,
  },
  {
    name: 'report',
    weight: 2,
    // роль без права на отчёты отчёт не открывает — у неё нет пункта меню; вместо него доска
    run: (u, rnd) =>
      u.reports
        ? u.call('report', `/api/reports?pipeline_ids=${pick(u.pipelines, rnd)}&${period(30)}`)
        : ACTIONS[0].run(u, rnd),
  },
];

// тяжёлый участник: отчёты по всем воронкам за всю историю и выгрузка всех сделок
export const HEAVY = [
  u =>
    u.call('heavy_report', `/api/reports?pipeline_ids=${u.pipelines.join(',')}&from=2000-01-01&to=${day(Date.now())}`),
  u =>
    u.call(
      'heavy_compare',
      `/api/reports/compare?pipeline_ids=${u.pipelines.join(',')}&from=2000-01-01&to=${day(Date.now())}`,
    ),
  u => u.call('heavy_export', '/api/export/deals.csv'),
];

export const pickAction = rnd => {
  const total = ACTIONS.reduce((s, a) => s + a.weight, 0);
  let r = rnd() * total;
  for (const a of ACTIONS) if ((r -= a.weight) < 0) return a;
  return ACTIONS[0];
};
