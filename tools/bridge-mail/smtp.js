// Маленький клиент SMTP (RFC 5321) без внешних пакетов: EHLO, STARTTLS или сразу TLS (порт 465), вход AUTH PLAIN
// или AUTH LOGIN, MAIL FROM, RCPT TO, DATA с удвоением точки в начале строки, QUIT. Без шифрования — только
// к своему компьютеру (127.0.0.1, localhost): пароль ящика по сети открытым текстом не уходит.
import net from 'node:net';
import tls from 'node:tls';

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);
const MODES = new Set(['tls', 'starttls', 'none']);
// имя сервера для TLS (SNI): по адресу IP имя не передаётся — Node отказывает, а сертификат сверяется с IP и так
const sni = host => (net.isIP(host) ? undefined : host);
const TIMEOUT_MS = 60_000;

export class SmtpError extends Error {
  constructor(message, code = null) {
    super(message);
    this.code = code;
  }
}

const cleanAddress = value => {
  const text = String(value || '').trim();
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(text)) throw new SmtpError(`Неверный адрес: ${text.slice(0, 100)}`);
  return text;
};

function open({ host, port, security, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const sock =
      security === 'tls'
        ? tls.connect({ host, port, servername: sni(host) }, () => resolve(sock))
        : net.connect({ host, port }, () => resolve(sock));
    sock.once('error', reject);
    sock.setTimeout(timeoutMs, () => sock.destroy(new SmtpError('SMTP не отвечает')));
  });
}

// ответ сервера: строки «250-…» до «250 …»
function reader(socket) {
  let buffer = '';
  let waiting = null;
  let failed = null;
  const wake = () => {
    const fn = waiting;
    waiting = null;
    fn?.();
  };
  const onData = chunk => {
    buffer += chunk.toString('utf8');
    wake();
  };
  const onError = error => {
    failed = error;
    wake();
  };
  const onClose = () => {
    failed ??= new SmtpError('SMTP закрыл соединение');
    wake();
  };
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  return {
    async reply() {
      const lines = [];
      for (;;) {
        let end = buffer.indexOf('\r\n');
        while (end < 0) {
          if (failed) throw failed;
          await new Promise(resolve => (waiting = resolve));
          end = buffer.indexOf('\r\n');
        }
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        lines.push(line);
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) return { code: Number(line.slice(0, 3)), lines };
      }
    },
    detach() {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    },
  };
}

// отправка письма: { host, port, security: 'tls' | 'starttls' | 'none', user, password, from, to: [адреса], raw }
export async function sendMail({
  host,
  port,
  security = 'tls',
  user,
  password,
  from,
  to,
  raw,
  name = 'bridge-mail',
  timeoutMs = TIMEOUT_MS,
}) {
  // опечатка в режиме («ssl», «TLS») не должна молча стать соединением без шифрования
  if (!MODES.has(security))
    throw new SmtpError(`Неизвестный режим SMTP_SECURITY «${security}»: tls, starttls или none`);
  if (security === 'none' && !LOCAL.has(host))
    throw new SmtpError('SMTP без шифрования — только к 127.0.0.1: пароль ящика ушёл бы открытым текстом');
  const rcpt = [...new Set(to.map(cleanAddress))];
  if (!rcpt.length) throw new SmtpError('Нет получателей');
  let socket = await open({ host, port, security, timeoutMs });
  let io = reader(socket);
  const expect = async (want, what) => {
    const answer = await io.reply();
    if (!want.includes(answer.code))
      throw new SmtpError(`SMTP ${what}: ${answer.lines.join(' ').slice(0, 300)}`, answer.code);
    return answer;
  };
  const say = (line, want, what = line.split(' ')[0]) => {
    socket.write(line + '\r\n');
    return expect(want, what);
  };
  try {
    await expect([220], 'приветствие');
    let ehlo = await say(`EHLO ${name}`, [250]);
    if (security === 'starttls') {
      if (!ehlo.lines.some(line => /^250[- ]STARTTLS/i.test(line))) throw new SmtpError('Сервер не умеет STARTTLS');
      await say('STARTTLS', [220]);
      io.detach();
      socket = await new Promise((resolve, reject) => {
        const sock = tls.connect({ socket, servername: sni(host) }, () => resolve(sock));
        sock.once('error', reject);
      });
      socket.setTimeout(timeoutMs, () => socket.destroy(new SmtpError('SMTP не отвечает')));
      io = reader(socket);
      ehlo = await say(`EHLO ${name}`, [250]);
    }
    if (user) {
      const auth = ehlo.lines.find(line => /^250[- ]AUTH\b/i.test(line)) || '';
      if (/\bPLAIN\b/i.test(auth))
        await say(`AUTH PLAIN ${Buffer.from(`\0${user}\0${password}`).toString('base64')}`, [235], 'AUTH');
      else if (/\bLOGIN\b/i.test(auth)) {
        await say('AUTH LOGIN', [334], 'AUTH');
        await say(Buffer.from(user).toString('base64'), [334], 'AUTH');
        await say(Buffer.from(password).toString('base64'), [235], 'AUTH');
      } else throw new SmtpError('Сервер не предлагает вход AUTH PLAIN или LOGIN');
    }
    await say(`MAIL FROM:<${cleanAddress(from)}>`, [250]);
    for (const address of rcpt) await say(`RCPT TO:<${address}>`, [250, 251]);
    await say('DATA', [354]);
    // точка в начале строки удваивается, конец письма — строка из одной точки
    const body = raw.toString('utf8').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    socket.write(body.endsWith('\r\n') ? body : body + '\r\n');
    await say('.', [250], 'DATA');
    try {
      await say('QUIT', [221]);
    } catch {
      // письмо уже принято
    }
  } finally {
    socket.destroy();
  }
}
