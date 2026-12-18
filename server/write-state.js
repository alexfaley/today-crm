// Состояние «поток записи держит базу»: пока поток загрузки внутри транзакции, запись из основного
// потока уткнулась бы в SQLITE_BUSY и заморозила цикл событий на время ожидания. Флаг ставит server/import-pool.js,
// читают ворота записи (server/write-gate.js) и таймеры основного потока, пишущие в базу: они пропускают такт.
let writing = false;
export const isWriting = () => writing;
export const setWriting = value => {
  writing = value === true;
};
