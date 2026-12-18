// Клиенты проверяют URL каждого перехода. В облаке только прокси разрешает внешнее имя,
// отбрасывает частные адреса и устанавливает соединение с проверенным IP.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';

export const egressProxyUrl = () => process.env.TODAY_CRM_EGRESS_PROXY;

export class ProxyError extends Error {
  constructor(status) {
    super(
      status === 403
        ? 'Прокси облака запретил адрес переезда (403). Обратитесь к администратору облака'
        : 'Прокси облака не смог подключиться к сервису переезда. Повторите позже или обратитесь к администратору облака',
    );
    this.status = status;
  }
}

export function migrationFetch(input, init = {}) {
  const raw = egressProxyUrl();
  if (!raw) return fetch(input, init);
  const target = new URL(input);
  let proxy;
  try {
    proxy = new URL(raw);
  } catch {
    throw new ProxyError();
  }
  if (
    proxy.protocol !== 'http:' ||
    proxy.username ||
    proxy.password ||
    proxy.pathname !== '/' ||
    proxy.search ||
    proxy.hash ||
    target.protocol !== 'https:' ||
    target.port ||
    target.username ||
    target.password
  )
    throw new ProxyError();

  return new Promise((resolve, reject) => {
    const authority = target.hostname + ':443';
    const connect = http.request({
      hostname: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      signal: init.signal,
      agent: false,
    });
    connect.on('error', () => reject(new ProxyError()));
    connect.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length || init.signal?.aborted) {
        socket.destroy();
        reject(new ProxyError(res.statusCode));
        return;
      }
      // TLS поверх готового туннеля. Для DNS нужен только сам прокси (edge),
      // имя назначения здесь служит для SNI и проверки сертификата.
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = () => tls.connect({ socket, servername: target.hostname });
      const req = https.request(
        target,
        { agent, method: init.method, headers: init.headers, signal: init.signal },
        response => {
          const status = response.statusCode;
          if (status < 200) {
            response.destroy();
            reject(new ProxyError());
            return;
          }
          const empty = [204, 205, 304].includes(status);
          if (empty) response.resume();
          resolve(new Response(empty ? null : Readable.toWeb(response), { status, headers: response.headers }));
        },
      );
      req.on('error', reject);
      req.end(init.body);
    });
    connect.end();
  });
}
