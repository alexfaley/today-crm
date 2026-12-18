// today CRM: состояние окна чата.
// Открыто одно окно; открыли другую переписку — текущая сворачивается в плашку. Плашек до трёх, четвёртая закрывает
// самую старую. Набор плашек и черновики — в localStorage браузера: переживают смену вкладки окна, сворачивание,
// закрытие и переход по CRM. Модуль в главном наборе (его читают плашки и значки каналов), поэтому маленький
import { useSyncExternalStore } from 'react';

export const MAX_DOCK = 3;
const STORE_KEY = 'today-crm:chat';

// разговор: сделка и ключ разговора thread (server/comms/thread-key.js); новая переписка без истории — контакт и канал
export const chatKey = target =>
  `${target.deal_id}|${target.thread || (target.contact_id && target.channel ? `new:${target.contact_id}:${target.channel}` : '')}`;

function readSaved() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    return {
      dock: Array.isArray(saved.dock) ? saved.dock.filter(item => item && item.deal_id).slice(0, MAX_DOCK) : [],
      drafts: saved.drafts && typeof saved.drafts === 'object' ? saved.drafts : {},
    };
  } catch {
    return { dock: [], drafts: {} };
  }
}

let state = { open: null, ...readSaved() };
const listeners = new Set();
function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ dock: state.dock, drafts: state.drafts }));
  } catch {
    // хранилище браузера переполнено или закрыто: окно работает и без него
  }
}
function set(next, persist = true) {
  state = { ...state, ...next };
  if (persist) save();
  listeners.forEach(fn => fn());
}

// плашка из окна: что известно окну о разговоре (имя, сделка, последнее сообщение, новые)
const asDock = open => ({
  key: open.key,
  deal_id: open.deal_id,
  thread: open.thread || null,
  contact_id: open.contact_id || null,
  channel: open.channel || null,
  title: open.title || '',
  deal_name: open.deal_name || '',
  last_text: open.last_text || '',
  last_direction: open.last_direction || '',
  unseen: open.unseen || 0,
});
// новая плашка сверху; больше MAX_DOCK — уходит самая старая
const withDocked = (dock, item) => [item, ...dock.filter(other => other.key !== item.key)].slice(0, MAX_DOCK);

export const chatStore = {
  get: () => state,
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  // открыть разговор: прежнее окно сворачивается в плашку; плашка этого разговора уходит в окно
  open(target) {
    const open = { ...target, key: chatKey(target) };
    const current = state.open;
    // тот же разговор или «любой разговор сделки» (плашка карточки), когда окно уже на этой сделке и канале
    const same =
      current &&
      (current.key === open.key ||
        (!target.thread &&
          !target.contact_id &&
          String(current.deal_id) === String(target.deal_id) &&
          (!target.channel || current.channel === target.channel)));
    if (same)
      return set({ open: { ...current, back: target.back ?? current.back, reply: target.reply ?? null } }, false);
    let dock = state.dock.filter(item => item.key !== open.key);
    const docked = state.dock.find(item => item.key === open.key);
    if (current) dock = withDocked(dock, asDock(current));
    set({ open: { ...docked, ...open }, dock });
  },
  minimize() {
    if (!state.open) return;
    set({ open: null, dock: withDocked(state.dock, asDock(state.open)) });
  },
  close: () => set({ open: null }, false),
  // окно нашло разговор (ключ, контакт, канал), перешло на другую вкладку или узнало о разговоре больше (имя,
  // последнее сообщение). Черновики остаются у своих ключей: у каждой вкладки свой
  describe(patch) {
    if (!state.open) return;
    const open = { ...state.open, ...patch };
    open.key = chatKey(open);
    // окно нашло разговор, который лежал плашкой: плашка уходит в окно
    const dock = state.dock.filter(item => item.key !== open.key);
    set({ open, dock }, open.key !== state.open.key || dock.length !== state.dock.length);
  },
  dismiss: key => set({ dock: state.dock.filter(item => item.key !== key) }),
  updateDock: (key, patch) => set({ dock: state.dock.map(item => (item.key === key ? { ...item, ...patch } : item)) }),
  draft: key => state.drafts[key] || '',
  setDraft(key, text) {
    const drafts = { ...state.drafts };
    if (text) drafts[key] = text;
    else delete drafts[key];
    state = { ...state, drafts };
    save();
  },
};

export const useChat = () => useSyncExternalStore(chatStore.subscribe, chatStore.get);
