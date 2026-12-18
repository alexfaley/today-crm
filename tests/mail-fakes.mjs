// Игрушечные серверы IMAP и SMTP на node:net для проверки почтового мостика (tools/bridge-mail): тесты
// tests/bridge-mail.test.js и сквозной e2e/bridge-mail.spec.js. Умеют ровно то, что зовёт мостик
import { Buffer } from 'node:buffer';
import net from 'node:net';

export function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// IMAP: ящик из писем { uid, raw } — messages во «Входящих» (INBOX), folders — другие папки { имя: [письма] };
// журнал команд и сложенные APPEND (они же ложатся в свою папку). starttls: true — сервер принимает STARTTLS
// и дальше ждёт TLS: в журнал идёт 'TLS' при первых байтах ClientHello; starttls: 'no' — отвечает на STARTTLS отказом
export function fakeImap({
  messages = [],
  folders = {},
  uidValidity = 7,
  user = 'sales@demo-firma.ru',
  password = 'secret',
} = {}) {
  const log = [];
  const appended = [];
  const server = net.createServer(socket => {
    let buffer = Buffer.alloc(0);
    let literal = null; // { tag, folder, size }
    let box = messages; // письма выбранной папки
    socket.write('* OK fake IMAP ready\r\n');
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (literal) {
          if (buffer.length < literal.size + 2) return;
          const raw = buffer.subarray(0, literal.size).toString('utf8');
          appended.push({ folder: literal.folder, raw });
          // как настоящий сервер: сложенное письмо лежит в папке и читается следующим SELECT
          const target = literal.folder === 'INBOX' ? messages : (folders[literal.folder] ??= []);
          target.push({ uid: Math.max(0, ...target.map(m => m.uid)) + 1, raw });
          buffer = buffer.subarray(literal.size + 2);
          socket.write(`${literal.tag} OK APPEND done\r\n`);
          literal = null;
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        const [tag, ...rest] = line.split(' ');
        const command = rest.join(' ');
        log.push(command.startsWith('LOGIN') ? 'LOGIN' : command);
        let match;
        if ((match = /^LOGIN "(.*)" "(.*)"$/.exec(command)))
          socket.write(
            match[1] === user && match[2] === password ? `${tag} OK logged in\r\n` : `${tag} NO bad login\r\n`,
          );
        else if ((match = /^SELECT "(.*)"$/.exec(command))) {
          box = match[1] === 'INBOX' ? messages : (folders[match[1]] ??= []);
          const next = Math.max(0, ...box.map(m => m.uid)) + 1;
          socket.write(
            `* ${box.length} EXISTS\r\n* OK [UIDVALIDITY ${uidValidity}] ok\r\n* OK [UIDNEXT ${next}] ok\r\n`,
          );
          socket.write(`${tag} OK [READ-WRITE] selected\r\n`);
        } else if ((match = /^UID SEARCH UID (\d+):\*$/.exec(command))) {
          const from = Number(match[1]);
          let found = box.filter(m => m.uid >= from).map(m => m.uid);
          // как настоящий сервер: «n:*» при n больше последнего отдаёт последнее письмо
          if (!found.length && box.length) found = [box.at(-1).uid];
          socket.write(`* SEARCH ${found.join(' ')}\r\n${tag} OK search done\r\n`);
        } else if ((match = /^UID FETCH (\d+) \(RFC822\.SIZE\)$/.exec(command))) {
          const m = box.find(item => item.uid === Number(match[1]));
          if (m) socket.write(`* 1 FETCH (UID ${m.uid} RFC822.SIZE ${Buffer.byteLength(m.raw)})\r\n`);
          socket.write(`${tag} OK fetch done\r\n`);
        } else if ((match = /^UID FETCH (\d+) \(BODY\.PEEK\[\]\)$/.exec(command))) {
          const m = box.find(item => item.uid === Number(match[1]));
          if (m) {
            const body = Buffer.from(m.raw);
            socket.write(
              Buffer.concat([
                Buffer.from(`* 1 FETCH (UID ${m.uid} BODY[] {${body.length}}\r\n`),
                body,
                Buffer.from(')\r\n'),
              ]),
            );
          }
          socket.write(`${tag} OK fetch done\r\n`);
        } else if ((match = /^APPEND "(.*)" \(\\Seen\) \{(\d+)\}$/.exec(command))) {
          literal = { tag, folder: match[1], size: Number(match[2]) };
          socket.write('+ go ahead\r\n');
        } else if (command === 'LOGOUT') {
          socket.write(`* BYE\r\n${tag} OK bye\r\n`);
          socket.end();
        } else socket.write(`${tag} BAD unknown\r\n`);
      }
    });
    socket.on('error', () => {});
  });
  return { server, log, appended, messages, folders };
}

// SMTP: принятые письма { from, to[], data }; auth — 'PLAIN' или 'LOGIN'
export function fakeSmtp({ auth = 'PLAIN', user = 'sales@demo-firma.ru', password = 'secret' } = {}) {
  const mails = [];
  const log = [];
  const server = net.createServer(socket => {
    let buffer = '';
    let state = 'cmd';
    let current = null;
    let data = [];
    socket.write('220 fake SMTP\r\n');
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (state === 'data') {
          if (line === '.') {
            mails.push({
              ...current,
              data: data.map(item => (item.startsWith('..') ? item.slice(1) : item)).join('\r\n'),
            });
            state = 'cmd';
            socket.write('250 queued\r\n');
          } else data.push(line);
          continue;
        }
        if (state === 'login-user') {
          state = Buffer.from(line, 'base64').toString() === user ? 'login-pass' : 'cmd';
          socket.write(state === 'login-pass' ? '334 UGFzc3dvcmQ6\r\n' : '535 bad\r\n');
          continue;
        }
        if (state === 'login-pass') {
          state = 'cmd';
          socket.write(Buffer.from(line, 'base64').toString() === password ? '235 ok\r\n' : '535 bad\r\n');
          continue;
        }
        log.push(line.startsWith('AUTH PLAIN ') ? 'AUTH PLAIN' : line);
        if (/^EHLO /.test(line)) socket.write(`250-fake\r\n250-SIZE 1000000\r\n250 AUTH ${auth}\r\n`);
        else if (line.startsWith('AUTH PLAIN ')) {
          const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
          socket.write(u === user && p === password ? '235 ok\r\n' : '535 bad\r\n');
        } else if (line === 'AUTH LOGIN') {
          state = 'login-user';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (/^MAIL FROM:<(.+)>$/.test(line)) {
          current = { from: /<(.+)>/.exec(line)[1], to: [] };
          socket.write('250 ok\r\n');
        } else if (/^RCPT TO:<(.+)>$/.test(line)) {
          current.to.push(/<(.+)>/.exec(line)[1]);
          socket.write('250 ok\r\n');
        } else if (line === 'DATA') {
          state = 'data';
          data = [];
          socket.write('354 go\r\n');
        } else if (line === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('500 unknown\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return { server, mails, log };
}
