// «ДемоТел»: выдуманный сервис телефонии и мессенджера, чтобы мостик можно было запустить без договора с оператором.
// Звонок «набирается» и через DEMOTEL_DELAY_MS миллисекунд завершается разговором, сообщение «уходит» и через
// столько же «доставляется». Настоящего сервиса здесь нет: файл целиком меняется на код под API вашего оператора.
//
// ЗАМЕНИТЬ ПОД НАСТОЯЩИЙ СЕРВИС: каждая функция ниже — место, где мостик говорит с сервисом. Мостик ждёт от адаптера
// только то, что описано в комментариях к функциям; всё остальное в server.js от сервиса не зависит.

const delay = Number(process.env.DEMOTEL_DELAY_MS ?? 1500);
let counter = 0;
const nextId = prefix => `${prefix}-${Date.now().toString(36)}-${(counter += 1)}`;

// Позвонить: сервис связывается с менеджером и набирает клиента.
// Вход: { to: номер клиента, manager: { id, email, name } }.
// Выход: { call_id } сразу, номер звонка у сервиса (он станет external_id в CRM). Итог звонка сервис присылает позже:
// у настоящего сервиса это его вебхук или опрос, здесь — вызов onFinished.
// onFinished({ status: 'answered' | 'missed' | 'busy' | 'failed', started_at: Date, duration_sec, recording_url? }).
// ЗАМЕНИТЬ: запрос «набрать номер» в API оператора; onFinished вызывайте из обработчика вебхука оператора о конце звонка.
export async function startCall({ to, manager }, onFinished) {
  void to;
  void manager;
  const callId = nextId('demotel-call');
  const startedAt = new Date();
  setTimeout(() => onFinished({ status: 'answered', started_at: startedAt, duration_sec: 42 }), delay);
  return { call_id: callId };
}

// Отправить сообщение клиенту.
// Вход: { channel, to, text, files: [{ name, mime, size, data: Buffer }] }, файлы мостик уже скачал по ссылкам CRM.
// Выход: { message_id } сразу после принятия сервисом. Бросьте ошибку, если сервис отказал: мостик сообщит CRM
// «не отправлено» с текстом ошибки. Дальнейшие статусы сервис присылает позже: onStatus('delivered' | 'read').
// ЗАМЕНИТЬ: запрос «отправить сообщение» в API мессенджера (файлы — его способом загрузки); onStatus вызывайте
// из обработчика вебхука мессенджера о доставке и прочтении.
export async function sendMessage({ channel, to, text, files }, onStatus) {
  if (!to) throw new Error('у сообщения нет получателя');
  void channel;
  void text;
  void files;
  const messageId = nextId('demotel-msg');
  setTimeout(() => onStatus('delivered'), delay);
  return { message_id: messageId };
}
