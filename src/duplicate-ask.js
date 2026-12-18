// today CRM: ответ 409 «Такой контакт уже есть» в формах. Форма отправляет запись
// через sendChecked; сервер нашёл ту же запись — открывается окно выбора (src/DuplicateDialog.jsx, его держит main.jsx),
// выбор уходит повтором того же запроса с отметкой:
//  - «Привязать к сделке» — { link_duplicate: true, enrich } (контакт в сделке, быстрая сделка);
//  - «Всё равно создать» / «Всё равно сохранить» — { force_duplicate: true }, только администратору (решает сервер);
//  - «Создать сделку с этим контактом» и «Открыть карточку» окно делает само и закрывает форму: запрос не повторяется.
// mode: 'new' — новая запись из формы контакта или компании; 'edit' — правка; 'link' — новый контакт сделки.
// draft — введённые телефоны и почта: с ними окно заводит сделку с найденным контактом.
export const DUPLICATE_ASK = 'today:duplicate-ask';

export const askDuplicate = request =>
  new Promise(resolve => window.dispatchEvent(new CustomEvent(DUPLICATE_ASK, { detail: { ...request, resolve } })));

// send(extra) — запрос формы с добавкой к телу; null — запись не сделана (отмена или ушли в найденную карточку)
export async function sendChecked(send, ask) {
  try {
    return await send({});
  } catch (error) {
    if (!error.duplicate) throw error;
    const extra = await askDuplicate({ ...ask, duplicate: error.duplicate });
    return extra ? send(extra) : null;
  }
}
