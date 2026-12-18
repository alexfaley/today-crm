// Разбор и сборка письма (RFC 5322, MIME) без внешних пакетов. Разбор: заголовки (с переносами строк), слова RFC 2047
// (=?utf-8?B?…?= и =?windows-1251?Q?…?=), части multipart любой вложенности, base64 и quoted-printable, кодировки
// через TextDecoder (utf-8, windows-1251, koi8-r и любые, что знает Node). Текст письма — первая часть text/plain,
// HTML — первая text/html (его CRM превращает в текст сама), остальные части с именем файла или не текстовые —
// вложения. Картинки внутри HTML (часть не «attachment» с Content-ID, на который HTML ссылается «cid:» — логотип
// подписи) вложениями не считаются: иначе каждое письмо клало бы в сделку те же логотипы.
// Сборка: письмо для SMTP с заголовками в UTF-8 (RFC 2047), текст в base64, вложения multipart/mixed.

const CRLF = '\r\n';
const MAX_DEPTH = 10; // вложенность multipart; глубже — части не разбираются
const MAX_PARTS = 200;

// --- кодировки ---

export function decodeBytes(bytes, charset = 'utf-8') {
  const name = String(charset || 'utf-8')
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, '');
  try {
    return new TextDecoder(name === 'us-ascii' || name === 'ascii' ? 'utf-8' : name).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export function decodeQuotedPrintable(text) {
  const clean = String(text).replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < clean.length; i += 1) {
    const char = clean[i];
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = clean.charCodeAt(i);
      if (code < 256) bytes.push(code);
      else bytes.push(...Buffer.from(char, 'utf8'));
    }
  }
  return Buffer.from(bytes);
}

// слова RFC 2047 в заголовке; пробелы между соседними словами выбрасываются (правило RFC)
export function decodeWords(value) {
  return String(value || '')
    .replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?)/g, '$1')
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (all, charset, encoding, data) => {
      const cs = charset.split('*')[0];
      const bytes =
        encoding.toUpperCase() === 'B'
          ? Buffer.from(data, 'base64')
          : decodeQuotedPrintable(data.replace(/_/g, ' ').replace(/=\r?\n/g, ''));
      return decodeBytes(bytes, cs);
    });
}

// --- заголовки ---

// заголовки → Map имя (строчными) → [значения]; строки-продолжения склеиваются
export function parseHeaders(text) {
  const headers = new Map();
  const lines = String(text).split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && current) {
      current.value += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    current = { name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() };
    if (!headers.has(current.name)) headers.set(current.name, []);
    headers.get(current.name).push(current);
  }
  const out = new Map();
  for (const [name, list] of headers)
    out.set(
      name,
      list.map(item => item.value),
    );
  return out;
}
const first = (headers, name) => headers.get(name)?.[0] ?? '';

// «text/plain; charset="utf-8"; name*=UTF-8''%D0%A1…» → { value, params }
export function parseParams(value) {
  const parts = [];
  let buf = '';
  let quoted = false;
  for (const char of String(value || '')) {
    if (char === '"') quoted = !quoted;
    if (char === ';' && !quoted) {
      parts.push(buf);
      buf = '';
    } else buf += char;
  }
  parts.push(buf);
  const params = {};
  const continued = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/s, '$1');
    // RFC 2231: name*0*=, name*1*= … и name*=utf-8''…
    const cont = /^([^*]+)\*(\d+)\*?$/.exec(key);
    if (cont) {
      (continued[cont[1]] ??= []).push({ n: Number(cont[2]), val, encoded: key.endsWith('*') });
      continue;
    }
    if (key.endsWith('*')) {
      params[key.slice(0, -1)] = decode2231(val);
      continue;
    }
    params[key] = decodeWords(val);
  }
  for (const [key, list] of Object.entries(continued)) {
    list.sort((a, b) => a.n - b.n);
    const joined = list.map(item => item.val).join('');
    params[key] = list[0].encoded ? decode2231(joined) : decodeWords(joined);
  }
  return { value: parts[0].trim().toLowerCase(), params };
}
function decode2231(value) {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value);
  const charset = match ? match[1] || 'utf-8' : 'utf-8';
  const data = match ? match[2] : value;
  const bytes = [];
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(data.slice(i + 1, i + 3))) {
      bytes.push(parseInt(data.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(...Buffer.from(data[i], 'utf8'));
  }
  return decodeBytes(Buffer.from(bytes), charset);
}

// список адресов заголовка: «"Петрова, Ирина" <irina@x.ru>, oleg@y.ru» → ['Петрова, Ирина <irina@x.ru>', 'oleg@y.ru']
// слова RFC 2047 раскрываются после разбиения на адреса: запятая внутри закодированного имени адреса не делит
export function parseAddresses(value) {
  const text = String(value || '');
  const out = [];
  let buf = '';
  let quoted = false;
  let angle = false;
  let escaped = false;
  for (const char of text) {
    // «\"» внутри кавычек — знак имени, а не конец кавычек
    if (escaped) escaped = false;
    else if (char === '\\' && quoted) escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (char === '<' && !quoted) angle = true;
    else if (char === '>' && !quoted) angle = false;
    if ((char === ',' || char === ';') && !quoted && !angle) {
      out.push(buf);
      buf = '';
    } else buf += char;
  }
  out.push(buf);
  return out
    .map(item => decodeWords(item.trim()))
    .filter(item => /@/.test(item))
    .map(item => {
      const match = /^(.*)<([^<>]+)>\s*$/.exec(item);
      if (!match) return item.replace(/\s*\(.*\)\s*$/, '');
      const name = match[1]
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/\\(.)/g, '$1')
        .trim();
      return name ? `${name} <${match[2].trim()}>` : match[2].trim();
    });
}

const ids = value => String(value || '').match(/<[^<>\s]+>/g) || [];

// --- части письма ---

function splitHead(buffer) {
  const text = buffer.toString('latin1');
  const match = /\r?\n\r?\n/.exec(text);
  if (!match) return { head: text, body: Buffer.alloc(0) };
  return { head: text.slice(0, match.index), body: buffer.subarray(match.index + match[0].length) };
}

function decodeBody(body, encoding) {
  const kind = String(encoding || '')
    .trim()
    .toLowerCase();
  if (kind === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (kind === 'quoted-printable') return decodeQuotedPrintable(body.toString('latin1'));
  return body;
}

function walk(buffer, out, depth) {
  if (out.parts++ > MAX_PARTS) return;
  const { head, body } = splitHead(buffer);
  // заголовки части — байты; не-ASCII в них (8bit) читаем как UTF-8
  const headers = parseHeaders(Buffer.from(head, 'latin1').toString('utf8'));
  const type = parseParams(first(headers, 'content-type') || 'text/plain; charset=us-ascii');
  const disposition = parseParams(first(headers, 'content-disposition'));
  if (type.value.startsWith('multipart/') && type.params.boundary && depth < MAX_DEPTH) {
    const boundary = Buffer.from('--' + type.params.boundary, 'latin1');
    const chunks = [];
    let at = body.indexOf(boundary);
    while (at >= 0) {
      let start = at + boundary.length;
      if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // --boundary-- конец
      if (body[start] === 0x0d) start += 1;
      if (body[start] === 0x0a) start += 1;
      const next = body.indexOf(boundary, start);
      let end = next < 0 ? body.length : next;
      if (body[end - 1] === 0x0a) end -= 1;
      if (body[end - 1] === 0x0d) end -= 1;
      chunks.push(body.subarray(start, end));
      at = next;
    }
    for (const chunk of chunks) walk(chunk, out, depth + 1);
    return;
  }
  const data = decodeBody(body, first(headers, 'content-transfer-encoding'));
  const name = disposition.params.filename || type.params.name || '';
  const attachment = disposition.value === 'attachment' || !!name;
  if (!attachment && type.value === 'text/plain' && out.text == null) out.text = decodeBytes(data, type.params.charset);
  else if (!attachment && type.value === 'text/html' && out.html == null)
    out.html = decodeBytes(data, type.params.charset);
  else if (attachment || !type.value.startsWith('text/') || type.value === 'message/rfc822')
    out.attachments.push({
      name: name || (type.value === 'message/rfc822' ? 'письмо.eml' : 'файл'),
      mime: type.value || 'application/octet-stream',
      data,
      // картинка внутри HTML: не «attachment» и с Content-ID (сверка со ссылками cid: — в parseMessage)
      cid: disposition.value !== 'attachment' ? contentId(first(headers, 'content-id')) : '',
    });
}
const contentId = value =>
  String(value || '')
    .trim()
    .replace(/^<|>$/g, '')
    .toLowerCase();
// Content-ID, на которые ссылается HTML письма: src="cid:…" (в ссылке бывает %-кодирование)
function cidRefs(html) {
  const refs = new Set();
  for (const [, ref] of String(html || '').matchAll(/\bcid:([^"'\s>)]+)/gi)) {
    let value = ref;
    try {
      value = decodeURIComponent(ref);
    } catch {
      // неверное %-кодирование — как есть
    }
    refs.add(contentId(value));
  }
  return refs;
}

// вложения без картинок внутри HTML; поле cid наружу не идёт
function inlineFree(files, html) {
  const refs = cidRefs(html);
  return files.filter(file => !(file.cid && refs.has(file.cid))).map(({ cid, ...file }) => file);
}

// письмо целиком (Buffer) → поля для CRM
export function parseMessage(raw) {
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const { head } = splitHead(buffer);
  const headers = parseHeaders(Buffer.from(head, 'latin1').toString('utf8'));
  const out = { text: null, html: null, attachments: [], parts: 0 };
  walk(buffer, out, 0);
  const one = name => decodeWords(first(headers, name));
  const date = Date.parse(first(headers, 'date'));
  return {
    headers,
    messageId: ids(first(headers, 'message-id'))[0]?.slice(1, -1) || '',
    inReplyTo: ids(first(headers, 'in-reply-to'))[0]?.slice(1, -1) || '',
    references: ids(first(headers, 'references')).map(id => id.slice(1, -1)),
    subject: one('subject'),
    from: parseAddresses(first(headers, 'from'))[0] || '',
    to: (headers.get('to') || []).flatMap(parseAddresses),
    cc: (headers.get('cc') || []).flatMap(parseAddresses),
    date: Number.isFinite(date) ? new Date(date) : null,
    text: out.text ?? '',
    html: out.html ?? '',
    attachments: inlineFree(out.attachments, out.html),
  };
}

// --- сборка ---

const isAscii = text => /^[\x20-\x7e]*$/.test(text);
// заголовок с не-ASCII — словами RFC 2047 по 45 байт (строка не длиннее 76)
export function encodeWord(text) {
  const value = String(text || '');
  if (isAscii(value)) return value;
  const out = [];
  let chunk = '';
  for (const char of value) {
    if (Buffer.byteLength(chunk + char) > 45) {
      out.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) out.push(chunk);
  return out.map(part => `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`).join(CRLF + ' ');
}
// имя в From: не-ASCII — словами RFC 2047; ASCII со спецзнаками RFC 5322 («Ivanov, Ivan», «A <B>») — в кавычках
// с экранированием, иначе запятая разрезала бы заголовок на два адреса
const SPECIALS = /[()<>[\]:;@\\,."]/;
const displayName = name => {
  const text = String(name).replace(/[\r\n]/g, '');
  if (!isAscii(text)) return encodeWord(text.replace(/["\\]/g, ''));
  return SPECIALS.test(text) ? `"${text.replace(/["\\]/g, char => '\\' + char)}"` : text;
};
const address = (name, addr) => (name ? `${displayName(name)} <${addr}>` : addr);
const wrap64 = buffer => (buffer.toString('base64').match(/.{1,76}/g) || []).join(CRLF);
// имя файла: RFC 2231 (filename*=UTF-8''…) и запасное ASCII
const fileParams = name => {
  const safe = String(name || 'file').replace(/[\r\n"\\]/g, '_');
  return isAscii(safe) ? `filename="${safe}"` : `filename*=UTF-8''${encodeURIComponent(safe)}`;
};

// письмо для SMTP: { from, fromName, to[], cc[], subject, text, messageId, inReplyTo, references[], date,
// attachments: [{ name, mime, data }] } → Buffer (строки CRLF)
export function buildMessage(mail) {
  // перевод строки в поле заголовка дописал бы в письмо чужой заголовок: такое письмо не собираем
  const fields = [
    mail.from,
    mail.fromName,
    mail.subject,
    mail.messageId,
    mail.inReplyTo,
    ...(mail.to || []),
    ...(mail.cc || []),
    ...(mail.references || []),
  ];
  if (fields.some(value => /[\r\n\0]/.test(String(value ?? '')))) throw new Error('Перевод строки в заголовке письма');
  const lines = [
    `From: ${address(mail.fromName, mail.from)}`,
    `To: ${mail.to.join(', ')}`,
    ...(mail.cc?.length ? [`Cc: ${mail.cc.join(', ')}`] : []),
    `Subject: ${encodeWord(mail.subject || '')}`,
    `Date: ${(mail.date || new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${mail.messageId}>`,
    ...(mail.inReplyTo ? [`In-Reply-To: <${mail.inReplyTo}>`] : []),
    ...(mail.references?.length ? [`References: ${mail.references.map(id => `<${id}>`).join(' ')}`] : []),
    'MIME-Version: 1.0',
  ];
  const text = [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap64(Buffer.from(mail.text || '', 'utf8')),
  ];
  if (!mail.attachments?.length) return Buffer.from([...lines, ...text, ''].join(CRLF), 'utf8');
  const boundary = `=_today_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const parts = [`Content-Type: multipart/mixed; boundary="${boundary}"`, '', `--${boundary}`, ...text];
  for (const file of mail.attachments) {
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(file.mime || '') ? file.mime : 'application/octet-stream';
    parts.push(
      `--${boundary}`,
      `Content-Type: ${mime}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; ${fileParams(file.name)}`,
      '',
      wrap64(file.data),
    );
  }
  parts.push(`--${boundary}--`, '');
  return Buffer.from([...lines, ...parts].join(CRLF), 'utf8');
}
