// today CRM: мелочи для маршрутов интеграций
export const fail = (res, status, message) => res.status(status).json({ error: message });
export const positiveId = value => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
// строка без пробелов по краям, не длиннее max; не строка — пустая
export const cleanText = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
