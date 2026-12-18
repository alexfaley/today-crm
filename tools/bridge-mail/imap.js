// Маленький клиент IMAP4rev1 (RFC 3501) без внешних пакетов: ровно то, что нужно мостику. Вход LOGIN, выбор папки
// SELECT, новые письма UID SEARCH UID n:*, размер UID FETCH (RFC822.SIZE), письмо целиком UID FETCH (BODY.PEEK[]) —
// без пометки «прочитано», копия отправленного APPEND. Соединение — TLS (порт 993) или STARTTLS; без шифрования —
// только к своему компьютеру (127.0.0.1, localhost): пароль ящика по сети открытым текстом не уходит.
import net from 'node:net';
import tls from 'node:tls';

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);
const MODES = new Set(['tls', 'starttls', 'none']);
// имя сервера для TLS (SNI): по адресу IP имя не передаётся — Node отказывает, а сертификат сверяется с IP и так
const sni = host => (net.isIP(host) ? undefined : host);
const TIMEOUT_MS = 60_000;
const MAX_LINE = 1024 * 1024; // строка ответа без литерала
const MAX_LITERAL = 64 * 1024 * 1024;

export class ImapError extends Error {}

// строка IMAP: всегда литералом-строкой в кавычках, кавычки и обратная косая экранируются; переводы строк — нельзя
const quote = value => {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) throw new ImapError('Перевод строки в аргументе IMAP');
  return `"${text.replace(/[\\"]/g, char => '\\' + char)}"`;
};

export async function connectImap({ host, port = 993, security = 'tls', timeoutMs = TIMEOUT_MS }) {
  // опечатка в режиме («ssl», «TLS») не должна молча стать соединением без шифрования
  if (!MODES.has(security))
    throw new ImapError(`Неизвестный режим IMAP_SECURITY «${security}»: tls, starttls или none`);
  if (security === 'none' && !LOCAL.has(host))
    throw new ImapError('IMAP без шифрования — только к 127.0.0.1: пароль ящика ушёл бы открытым текстом');
  const socket = await new Promise((resolve, reject) => {
    const done = sock => {
      sock.removeListener('error', reject);
      resolve(sock);
    };
    const sock =
      security === 'tls'
        ? tls.connect({ host, port, servername: sni(host) }, () => done(sock))
        : net.connect({ host, port }, () => done(sock));
    sock.once('error', reject);
    sock.setTimeout(timeoutMs, () => sock.destroy(new ImapError('IMAP не отвечает')));
  });
  const client = new ImapClient(socket, host, timeoutMs);
  try {
    await client.greeting();
    if (security === 'starttls') await client.startTls();
  } catch (error) {
    client.socket.destroy();
    throw error;
  }
  return client;
}

export class ImapClient {
  constructor(socket, host, timeoutMs) {
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.seq = 0;
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.waiting = null;
    this.failed = null;
    socket.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake();
    });
    socket.on('error', error => {
      this.failed = error;
      this.wake();
    });
    socket.on('close', () => {
      this.failed ??= new ImapError('IMAP закрыл соединение');
      this.wake();
    });
  }

  wake() {
    const wake = this.waiting;
    this.waiting = null;
    wake?.();
  }
  async more() {
    if (this.failed) throw this.failed;
    await new Promise(resolve => (this.waiting = resolve));
    if (this.failed && !this.buffer.length) throw this.failed;
  }

  // одна строка ответа с литералами: { text, literals: [Buffer] }
  async readResponse() {
    let text = '';
    const literals = [];
    for (;;) {
      let end = this.buffer.indexOf('\r\n');
      while (end < 0) {
        if (this.buffer.length > MAX_LINE) throw new ImapError('Слишком длинная строка IMAP');
        await this.more();
        end = this.buffer.indexOf('\r\n');
      }
      const line = this.buffer.subarray(0, end).toString('utf8');
      this.buffer = this.buffer.subarray(end + 2);
      text += line;
      const literal = /\{(\d+)\}$/.exec(line);
      if (!literal) return { text, literals };
      const size = Number(literal[1]);
      if (size > MAX_LITERAL) throw new ImapError('Письмо больше предела мостика');
      while (this.buffer.length < size) await this.more();
      literals.push(Buffer.from(this.buffer.subarray(0, size)));
      this.buffer = this.buffer.subarray(size);
    }
  }

  async greeting() {
    const { text } = await this.readResponse();
    if (!/^\* (OK|PREAUTH)/i.test(text)) throw new ImapError('IMAP не поздоровался: ' + text.slice(0, 200));
  }

  // команда: ответы до строки со своим тегом; не OK — ошибка. raw — тело литерала (APPEND)
  async command(line, raw = null) {
    const tag = `A${++this.seq}`;
    const untagged = [];
    if (raw) {
      this.socket.write(`${tag} ${line} {${raw.length}}\r\n`);
      const go = await this.readResponse();
      if (!go.text.startsWith('+')) throw new ImapError(`IMAP отказал: ${go.text.slice(0, 200)}`);
      this.socket.write(Buffer.concat([raw, Buffer.from('\r\n')]));
    } else this.socket.write(`${tag} ${line}\r\n`);
    for (;;) {
      const response = await this.readResponse();
      if (response.text.startsWith(tag + ' ')) {
        if (!/^\S+ OK/i.test(response.text))
          throw new ImapError(`IMAP: ${line.split(' ')[0]} — ${response.text.slice(tag.length + 1, 300)}`);
        return untagged;
      }
      untagged.push(response);
    }
  }

  async startTls() {
    await this.command('STARTTLS');
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('close');
    plain.removeAllListeners('error');
    const secure = await new Promise((resolve, reject) => {
      const sock = tls.connect({ socket: plain, servername: sni(this.host) }, () => resolve(sock));
      sock.once('error', reject);
    });
    secure.setTimeout(this.timeoutMs, () => secure.destroy(new ImapError('IMAP не отвечает')));
    this.attach(secure);
  }

  async login(user, password) {
    return this.command(`LOGIN ${quote(user)} ${quote(password)}`);
  }

  // папка: { uidValidity, uidNext, exists }
  async select(folder = 'INBOX') {
    const out = { uidValidity: null, uidNext: null, exists: 0 };
    for (const { text } of await this.command(`SELECT ${quote(folder)}`)) {
      const validity = /\[UIDVALIDITY (\d+)\]/i.exec(text);
      const next = /\[UIDNEXT (\d+)\]/i.exec(text);
      const exists = /^\* (\d+) EXISTS/i.exec(text);
      if (validity) out.uidValidity = Number(validity[1]);
      if (next) out.uidNext = Number(next[1]);
      if (exists) out.exists = Number(exists[1]);
    }
    return out;
  }

  // номера писем начиная с from (по возрастанию). «n:*» сервер отвечает и последним письмом, если оно меньше n
  async uidsFrom(from) {
    const uids = [];
    for (const { text } of await this.command(`UID SEARCH UID ${Number(from)}:*`)) {
      const match = /^\* SEARCH(.*)$/i.exec(text);
      if (match) for (const id of match[1].trim().split(/\s+/)) if (/^\d+$/.test(id)) uids.push(Number(id));
    }
    return uids.filter(uid => uid >= from).sort((a, b) => a - b);
  }

  async size(uid) {
    for (const { text } of await this.command(`UID FETCH ${Number(uid)} (RFC822.SIZE)`)) {
      const match = /RFC822\.SIZE (\d+)/i.exec(text);
      if (match) return Number(match[1]);
    }
    return null;
  }

  // письмо целиком, без пометки «прочитано»
  async fetchRaw(uid) {
    for (const { text, literals } of await this.command(`UID FETCH ${Number(uid)} (BODY.PEEK[])`))
      if (/FETCH/i.test(text) && literals.length) return literals[0];
    return null;
  }

  // копия отправленного в папку (Отправленные) с флагом \Seen
  async append(folder, raw) {
    return this.command(`APPEND ${quote(folder)} (\\Seen)`, raw);
  }

  async logout() {
    try {
      await this.command('LOGOUT');
    } catch {
      // сервер мог закрыть соединение раньше ответа
    }
    this.socket.destroy();
  }
}
