// Почтовый мостик (tools/bridge-mail) настоящим путём: игрушечные IMAP и SMTP (tests/mail-fakes.mjs),
// мостик внешним процессом на свободном порту, подключение «Почта» через API настроек. Письмо из ящика ложится
// в сделку контакта; «Ответить всем» в ленте открывает вкладку «Почта» окна чата, ответ уходит по SMTP с In-Reply-To
// и копией. MAIL_SHOTS=<папка> — снимки ленты и окна для владельца продукта
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTcp } from 'node:net';
import { commsTest as test, expect, openMail, uniqueName } from './fixtures.js';
import { cleanBridges, deleteLink } from './comms-bridge.js';
import { fakeImap, fakeSmtp, listen } from '../tests/mail-fakes.mjs';
import { parseMessage } from '../tools/bridge-mail/mime.js';

test.afterEach(({ api }) => cleanBridges(api));

const SHOTS = process.env.MAIL_SHOTS;
const PASSWORD = 'mailbox-test-password';

async function freePort() {
  const probe = createTcp();
  await new Promise(wake => probe.listen(0, '127.0.0.1', wake));
  const { port } = probe.address();
  await new Promise(wake => probe.close(wake));
  return port;
}

function startBridge(env) {
  const child = spawn(process.execPath, ['tools/bridge-mail/server.js'], {
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', POLL_SEC: '5', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk;
      if (/listening on port (\d+)/.test(out)) resolve({ stop: () => child.kill() });
    });
    child.on('exit', code => reject(new Error(`мостик завершился: ${code}`)));
    setTimeout(() => reject(new Error('мостик не запустился')), 10_000);
  });
}

const until = async (read, ok, what) => {
  for (let i = 0; i < 200; i += 1) {
    const value = await read();
    if (ok(value)) return value;
    await new Promise(wake => setTimeout(wake, 100));
  }
  throw new Error('не дождались: ' + what);
};

const crlf = text => text.replace(/\r?\n/g, '\r\n');
const b64 = text => Buffer.from(text).toString('base64');

test('почта: письмо из ящика ложится в сделку, «Ответить всем» уходит по SMTP цепочкой', async ({
  page,
  api,
  baseURL,
}) => {
  // путь длинный: ответ, карточка контакта, второй ящик, повтор после сбоя SMTP
  test.setTimeout(90_000);
  const tag = uniqueName('m').replace(/\W+/g, '').toLowerCase();
  const mailbox = `sales-${tag}@demo-firma.test`;
  const client = `irina-${tag}@kedr-demo.test`;
  const colleague = `oleg-${tag}@kedr-demo.test`;
  const imap = fakeImap({ user: mailbox, password: PASSWORD, messages: [] });
  const smtp = fakeSmtp({ user: mailbox, password: PASSWORD });
  const [imapPort, smtpPort, port] = [await listen(imap.server), await listen(smtp.server), await freePort()];
  const state = mkdtempSync(join(tmpdir(), 'bridge-mail-e2e-'));
  const [pipeline] = await api.pipelines();
  const link = await api.post('/api/integrations/links', {
    name: uniqueName('Почта отдела'),
    kind: 'mail',
    url: `http://127.0.0.1:${port}/webhook`,
    pipeline_id: pipeline.id,
    mailbox,
    personal: false,
    inbox_unknown: true,
  });
  const [stage] = await api.stages();
  const name = uniqueName('Ирина Смирнова');
  const contact = await api.post('/api/contacts', { name, email: client });
  const dealName = uniqueName('ГК «Кедр»');
  const deal = { ...(await api.createDeal(dealName, stage.id, { contact_id: contact.id })), name: dealName };

  const original = `kp-${tag}@kedr-demo.test`;
  imap.messages.push({
    uid: 1,
    raw: crlf(`From: =?UTF-8?B?${b64(name)}?= <${client}>
To: ${mailbox}
Cc: =?UTF-8?B?${b64('Олег Кузнецов')}?= <${colleague}>
Subject: =?UTF-8?B?${b64('Re: КП на обслуживание сайта, декабрь')}?=
Message-ID: <${original}>
Date: ${new Date(Date.now() - 3 * 60_000).toUTCString()}
Content-Type: multipart/mixed; boundary="b"

--b
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: base64

${b64('Анна, директор согласовал второй вариант. Можно начать с 15 декабря? Реквизиты во вложении.\n\n> Ирина, добрый день! Высылаю коммерческое предложение по нашему разговору.')}
--b
Content-Type: application/pdf
Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent('Реквизиты_Кедр.pdf')}
Content-Transfer-Encoding: base64

${b64('%PDF-1.4 реквизиты')}
--b--
`),
  });

  const app = await startBridge({
    PORT: String(port),
    CRM_URL: baseURL,
    CRM_KEY: link.token,
    WEBHOOK_SECRET: link.secret,
    MAILBOX: mailbox,
    STATE_FILE: join(state, 'state.json'),
    START_UID: '1',
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: String(imapPort),
    IMAP_SECURITY: 'none',
    IMAP_USER: mailbox,
    IMAP_PASSWORD: PASSWORD,
    SMTP_PORT: String(smtpPort),
    SMTP_SECURITY: 'none',
    // копия в «Отправленные» и чтение «Отправленных» — одна папка: письмо из CRM мостик прочтёт обратно
    SENT_FOLDER: 'Sent',
    IMAP_SENT_FOLDER: 'Sent',
  });
  try {
    // письмо из ящика — в сделке контакта, с файлом
    const letter = await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.kind === 'email'),
      row => row?.attachments?.length === 1,
      'письмо с файлом в сделке',
    );
    expect(letter.direction).toBe('incoming');
    expect(letter.subject).toBe('Re: КП на обслуживание сайта, декабрь');

    await page.goto(`/deals/${deal.id}`);
    const entry = page.locator('.comms-mail', { hasText: 'КП на обслуживание сайта' });
    await expect(entry).toContainText('Входящее письмо');
    await openMail(entry);
    await expect(entry).toContainText(`${client} → ${mailbox}`);
    await expect(entry).toContainText('Реквизиты_Кедр.pdf');
    await expect(entry.locator('.comms-mail-quote')).toContainText('Ирина, добрый день!');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/deal-mail-feed.png` });

    await entry.getByRole('button', { name: 'Ответить всем' }).click();
    const win = page.getByRole('dialog', { name: `Чат сделки ${deal.name}` });
    await expect(win).toBeVisible();
    await expect(win.getByRole('tab', { selected: true })).toContainText('Почта');
    await expect(win.getByLabel('Тема')).toHaveValue('Re: КП на обслуживание сайта, декабрь');
    await expect(win.getByLabel('Кому')).toHaveValue(client);
    await expect(win.getByLabel('Копия')).toHaveValue(colleague);
    await win
      .getByRole('textbox', { name: 'Сообщение' })
      .fill('Ирина, да, начинаем с 15 декабря.\nДоговор пришлю сегодня.');
    if (SHOTS) await win.screenshot({ path: `${SHOTS}/chat-mail-compose.png` });
    await win.getByRole('textbox', { name: 'Сообщение' }).press('ControlOrMeta+Enter');

    await until(
      () => smtp.mails.length,
      count => count === 1,
      'письмо на SMTP',
    );
    const sent = parseMessage(Buffer.from(smtp.mails[0].data));
    expect(smtp.mails[0].to.sort()).toEqual([client, colleague].sort());
    expect(sent.inReplyTo).toBe(original);
    expect(sent.references).toContain(original);
    expect(sent.subject).toBe('Re: КП на обслуживание сайта, декабрь');
    expect(sent.text).toBe('Ирина, да, начинаем с 15 декабря.\nДоговор пришлю сегодня.');
    const answer = await until(
      async () =>
        (await api.deal(deal.id)).communications.find(item => item.kind === 'email' && item.direction === 'outgoing'),
      row => row?.status === 'sent',
      'статус «отправлено»',
    );
    expect(answer.mail.cc.map(item => item.address)).toEqual([colleague]);
    // копия ответа легла в «Отправленные», мостик прочёл её исходящим: в сделке по-прежнему одна строка ответа
    await until(
      () => {
        try {
          return JSON.parse(readFileSync(join(state, 'state.json'), 'utf8')).folders.Sent?.lastUid;
        } catch {
          return 0;
        }
      },
      uid => uid === 1,
      'копия из «Отправленных» прочитана',
    );
    const outgoing = (await api.deal(deal.id)).communications.filter(
      item => item.kind === 'email' && item.direction === 'outgoing',
    );
    expect(outgoing.map(item => item.id)).toEqual([answer.id]);
    await expect(win.locator('.comms-mail-card.is-out')).toContainText('Договор пришлю сегодня.');

    // карточка контакта: значок письма открывает письмо из CRM (mailto нет, ящик есть) на переписке контакта
    await page.goto(`/contacts/${contact.id}`);
    await expect(page.locator('.entity-quick-actions a[href^="mailto:"]')).toHaveCount(0);
    await page.getByRole('button', { name: `Написать письмо: ${name}` }).click();
    const card = page.getByRole('dialog', { name: `Чат сделки ${deal.name}` });
    await expect(card.getByRole('tab', { selected: true })).toContainText('Почта');
    await expect(card.getByLabel('Кому')).toHaveValue(client);
    await card.getByRole('button', { name: 'Закрыть чат' }).click();

    // два ящика: новое письмо — с выбором «От», ответ — с ящика своего письма
    const second = await api.post('/api/integrations/links', {
      name: uniqueName('Почта Анны'),
      kind: 'mail',
      url: `http://127.0.0.1:${await freePort()}/webhook`,
      pipeline_id: pipeline.id,
      mailbox: `anna-${tag}@demo-firma.test`,
      personal: false,
      inbox_unknown: false,
    });
    try {
      const freshContact = uniqueName('Олег Кузнецов');
      const fresh = await api.post('/api/contacts', { name: freshContact, email: colleague });
      const freshName = uniqueName('ООО «Сосна»');
      const freshDeal = await api.createDeal(freshName, stage.id, { contact_id: fresh.id });
      await page.goto(`/deals/${freshDeal.id}`);
      await page.getByRole('button', { name: `Написать письмо: ${freshContact}` }).click();
      const pick = page.getByRole('dialog', { name: `Чат сделки ${freshName}` });
      const from = pick.getByRole('button', { name: 'От', exact: true });
      await expect(from).toContainText(mailbox);
      await from.click();
      await page.getByRole('option', { name: new RegExp(`anna-${tag}`) }).click();
      await expect(from).toContainText(`anna-${tag}@demo-firma.test`);
      await expect(pick.locator('.chatw-who')).toContainText(`пишем с anna-${tag}@demo-firma.test`);
      await pick.getByRole('button', { name: 'Закрыть чат' }).click();
      await page.goto(`/deals/${deal.id}`);
      const sent = await openMail(page.locator('.comms-mail', { hasText: 'начинаем с 15 декабря' }));
      await sent.getByRole('button', { name: 'Ответить', exact: true }).click();
      const replyWin = page.getByRole('dialog', { name: `Чат сделки ${deal.name}` });
      await expect(replyWin.getByLabel('Тема')).toHaveValue('Re: КП на обслуживание сайта, декабрь');
      await expect(replyWin.getByRole('button', { name: 'От', exact: true })).toHaveCount(0);
      await replyWin.getByRole('button', { name: 'Закрыть чат' }).click();
    } finally {
      await deleteLink(api, second.id);
    }

    // ящик не отвечает: письмо «не отправлено», «Повторить» в ленте отправляет его снова
    smtp.server.close();
    await page.goto(`/contacts/${contact.id}`);
    await page.getByRole('button', { name: `Написать письмо: ${name}` }).click();
    const again = page.getByRole('dialog', { name: `Чат сделки ${deal.name}` });
    await again.getByLabel('Тема').fill('Договор');
    await again.getByRole('textbox', { name: 'Сообщение' }).fill('Договор во вложении пришлю отдельно.');
    await again.getByRole('textbox', { name: 'Сообщение' }).press('ControlOrMeta+Enter');
    await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.subject === 'Договор'),
      row => row?.status === 'failed',
      'письмо не отправлено',
    );
    await new Promise(wake => smtp.server.listen(smtpPort, '127.0.0.1', wake));
    await page.goto(`/deals/${deal.id}`);
    const failed = page.locator('.comms-mail', { hasText: 'Договор во вложении' });
    await expect(failed.locator('.comms-fail')).toBeVisible();
    await failed.getByRole('button', { name: 'Повторить' }).click();
    await until(
      () => smtp.mails.length,
      count => count === 2,
      'повтор на SMTP',
    );
    await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.subject === 'Договор'),
      row => row?.status === 'sent',
      'повтор отправлен',
    );
    if (SHOTS) {
      await win.screenshot({ path: `${SHOTS}/chat-mail-thread.png` });
      await page.reload();
      await expect(page.locator('.comms-mail').first()).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/deal-mail-thread.png` });
      await page.evaluate(() => (document.documentElement.dataset.theme = 'graphite'));
      await page.screenshot({ path: `${SHOTS}/deal-mail-dark.png` });
    }
  } finally {
    app.stop();
    imap.server.close();
    smtp.server.close();
    rmSync(state, { recursive: true, force: true });
    await deleteLink(api, link.id);
  }
});
