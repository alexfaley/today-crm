import { pathForDeal } from './route.js';

// ссылка на сделку в отчётах: настоящий <a href>, чтобы работали контекстное меню («Открыть ссылку
// в новой вкладке», щелчок двумя пальцами на тачпаде), Cmd/Ctrl/Shift-щелчок и средняя кнопка. Обычный щелчок
// открывает сделку внутри приложения без перезагрузки
export const plainClick = event =>
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0);

export default function DealLink({ id, onOpen, children, ...rest }) {
  return (
    <a
      {...rest}
      href={pathForDeal(id)}
      data-deal={id}
      onClick={event => {
        if (!plainClick(event)) return;
        event.preventDefault();
        onOpen(id);
      }}
    >
      {children}
    </a>
  );
}
