// Настольная обёртка today CRM. При сборке этот файл копируется в рабочую папку как CommonJS.
/* global process, setTimeout, clearTimeout */
const port = process.parentPort;
let http;
let crm;

async function runServer() {
  const { default: express } = await import('express');
  // Точка входа CRM сама запускает Express. Забираем HTTP-сервер для закрытия и подтверждения запуска.
  const listen = express.application.listen;
  express.application.listen = function (...args) {
    http = listen.apply(this, args);
    http.once('listening', () => port.postMessage({ type: 'ready' }));
    http.once('error', sendFailure);
    return http;
  };
  try {
    crm = await import('./server/index.js');
  } finally {
    express.application.listen = listen;
  }
}

function sendFailure(error) {
  port.postMessage({ type: 'failure', code: error.code, detail: error.message });
}

async function runBackup(destination) {
  const { createBackup } = await import('./scripts/backup.mjs');
  // Та же операция, которую вызывает команда backup.mjs create.
  const folder = await createBackup({ destination });
  port.postMessage({ type: 'backup', folder });
}

const [action, destination] = process.argv.slice(2);
const started = (action === 'backup' ? runBackup(destination) : runServer()).catch(sendFailure);
port.once('message', async ({ data }) => {
  if (data !== 'stop') return;
  await started;
  if (http?.listening) {
    // Долгий опрос переписки может держать соединение после закрытия окна.
    const timer = setTimeout(() => http.closeAllConnections(), 5000);
    await new Promise(resolve => http.close(resolve));
    clearTimeout(timer);
  }
  crm?.migrationRunner.stop();
  await crm?.migrationRunner.idle();
  crm?.db.close();
  process.exit(0);
});
