// today CRM: якорь внутри настроек (ссылка «Загрузить свой скин» в меню «Тема и скин» ведёт
// к блоку в «Общих настройках»). Экран настроек грузится отдельным файлом, поэтому блок ждём до 3 с, потом
// прокручиваем к нему и пишем якорь в адрес (/settings#custom-skin): ссылку можно отправить и открыть сразу.
import { appPath } from './app-base.js';

export const CUSTOM_SKIN_ANCHOR = 'custom-skin';

export function scrollToSettingsAnchor(id, waitMs = 3000) {
  const started = performance.now();
  const step = () => {
    const target = document.getElementById(id);
    if (target) {
      window.history.replaceState(window.history.state, '', appPath(`/settings#${id}`));
      target.scrollIntoView({ block: 'center' });
      return;
    }
    if (performance.now() - started < waitMs) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
