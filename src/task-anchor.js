// Возврат из сделки «примерно на ту же строку» задач. Открывая сделку из «Задач»,
// запоминаем задачу и её место среди строк; вернувшись, крутим к той же задаче, а если её закрыли и строки нет —
// к строке, которая встала на её место. Список подгружается страницами: если строк пока меньше, крутим к последней
// и ждём следующую порцию, но не дольше нескольких секунд.
let anchor = null;

const rows = () => [...document.querySelectorAll('[data-task-id]')];

export function rememberTaskAnchor(taskId) {
  const index = rows().findIndex(row => row.dataset.taskId === String(taskId));
  anchor = { taskId: String(taskId), index: Math.max(0, index) };
}

export const forgetTaskAnchor = () => {
  anchor = null;
};

export function restoreTaskAnchor({ timeoutMs = 4000 } = {}) {
  const wanted = anchor;
  anchor = null;
  if (!wanted) return;
  const started = Date.now();
  let lastCount = -1;
  const step = () => {
    const list = rows();
    const same = list.find(row => row.dataset.taskId === wanted.taskId);
    const enough = list.length > wanted.index;
    const target = same || (enough ? list[wanted.index] : list.at(-1));
    if (target) target.scrollIntoView({ block: 'center' });
    if (same || (enough && list.length === lastCount) || Date.now() - started > timeoutMs) return;
    lastCount = list.length;
    setTimeout(step, 150);
  };
  setTimeout(step, 0);
}
