// Настольная обёртка today CRM.
/* global process, setTimeout, clearTimeout */
import { utilityProcess } from 'electron';
import { createServer } from 'node:net';
import { join } from 'node:path';

const reservedPorts = new Set([3001, 3002, 5173]);

function probePort(host, preferred) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(preferred, host, () => {
      const { port } = probe.address();
      probe.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

export async function freePort(host, preferred) {
  if (Number.isInteger(preferred) && preferred > 1023 && preferred <= 65535 && !reservedPorts.has(preferred)) {
    try {
      return await probePort(host, preferred);
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  let port;
  do port = await probePort(host, 0);
  while (reservedPorts.has(port));
  return port;
}

export function startProcess(runtime, dataDir, { host = '127.0.0.1', port, backup }) {
  const systemEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|USERPROFILE|SystemRoot|TEMP|TMP|TMPDIR|LANG)$/i.test(key),
    ),
  );
  // Переменные серверной установки и .env сюда не попадают, чтобы пути и настройки прокси не уехали за пределы профиля.
  const child = utilityProcess.fork(join(runtime, 'desktop-entry.cjs'), backup ? ['backup', backup] : ['server'], {
    cwd: runtime,
    serviceName: backup ? 'today CRM: резервная копия' : 'today CRM: сервер',
    env: {
      ...systemEnv,
      NODE_ENV: 'production',
      DATABASE_PATH: join(dataDir, 'today-crm.db'),
      UPLOAD_DIR: join(dataDir, 'uploads'),
      HOST: host,
      PORT: String(port ?? ''),
      COOKIE_SECURE: '0',
      TODAY_CRM_UPDATE_FEED: 'off',
    },
  });
  let finished = false;
  const exited = new Promise(resolve =>
    child.once('exit', code => {
      finished = true;
      resolve(code);
    }),
  );
  const result = new Promise((resolve, reject) => {
    const onMessage = message => {
      if (message.type === 'failure') reject(Object.assign(new Error(message.detail), { code: message.code }));
      if (message.type === 'ready') resolve();
      if (message.type === 'backup') resolve(message.folder);
    };
    child.on('message', onMessage);
    exited.then(code => {
      child.off('message', onMessage);
      reject(new Error(`Процесс завершился с кодом ${code}`));
    });
  });
  let stopping;

  return {
    result,
    exited,
    stop() {
      if (stopping || finished) return exited;
      stopping = exited;
      child.postMessage('stop');
      const timer = setTimeout(() => child.kill(), 8000);
      exited.then(() => clearTimeout(timer));
      return stopping;
    },
  };
}

export async function waitForServer(service) {
  let timer;
  try {
    await Promise.race([
      service.result,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Сервер не ответил за 60 секунд')), 60_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
