// Ошибка проверки события мостика или действия из CRM: status (4xx) и текст уходят ответом как есть
// (server/comms/api.js, server/comms/actions.js, server/comms/mail.js)
export class CommsError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
