import { appBase, appPath } from './app-base.js';

const sectionPaths = {
  deals: '/deals',
  tasks: '/tasks',
  contacts: '/contacts',
  companies: '/companies',
  all: '/lists/all',
  files: '/files',
  reports: '/reports',
  // «Мой день» на телефоне; на компьютере адрес ведёт на вкладку «Мой день» в «Отчётах»
  today: '/today',
  settings: '/settings',
  search: '/search',
  inbox: '/inbox',
  chats: '/chats',
  'pipeline-settings': '/pipelines/settings',
};

export function pathForView(view) {
  return appPath(sectionPaths[view] || '/deals');
}
export function pathForDeal(id) {
  return appPath('/deals/' + Number(id));
}
export function pathForEntity(kind, id) {
  const folder = kind === 'contact' ? 'contacts' : 'companies';
  return appPath(`/${folder}/${Number(id)}`);
}

// куда ведёт задача в новой вкладке: своего адреса у задачи нет, открывается то, к чему она
// привязана, — сделка, иначе компания, иначе контакт, как щелчок по «Объекту» в списке задач. null — задача ни к чему
// не привязана, пункта «Открыть в новой вкладке» у неё нет
export function pathForTask(task) {
  if (task?.deal_id) return pathForDeal(task.deal_id);
  if (task?.company_id) return pathForEntity('company', task.company_id);
  if (task?.contact_id) return pathForEntity('contact', task.contact_id);
  return null;
}

function stripBase(pathname) {
  const inside = appBase && (pathname === appBase || pathname.startsWith(appBase + '/'));
  const local = inside ? pathname.slice(appBase.length) : pathname;
  return local.replace(/\/+$/, '') || '/';
}

export function parseRoute(pathname, search = '') {
  const path = stripBase(pathname);
  const dealMatch = /^\/deals\/([1-9]\d*)$/.exec(path);
  if (dealMatch) return { kind: 'deal', id: Number(dealMatch[1]) };
  const entityMatch = /^\/(contacts|companies)\/([1-9]\d*)$/.exec(path);
  if (entityMatch) {
    const [, folder, id] = entityMatch;
    return { kind: 'entity', entityKind: folder === 'contacts' ? 'contact' : 'company', id: Number(id) };
  }
  if (path === '/deals/all') return { kind: 'allDeals' };
  if (path === '/' || path === '/deals') {
    const pipelineId = Number(new URLSearchParams(search).get('pipeline')) || null;
    return { kind: 'view', view: 'deals', pipelineId };
  }
  for (const [view, sectionPath] of Object.entries(sectionPaths)) {
    if (sectionPath === path) return { kind: 'view', view };
  }
  return { kind: 'unknown' };
}
