// Письмо на экране: своё и цитата, кому уйдёт ответ, «Re:», подпись цепочки, адреса в поле «Кому»
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { replySubject as sharedReplySubject } from '../src/mail-subject.js';
import {
  mailDraftFor,
  parseAddressInput,
  quoteLine,
  replyPeople,
  replySubject,
  splitQuote,
  threadNote,
} from '../src/mail-view.js';

test('цитата: «>», «пишет:», «On … wrote:», «-----Original Message-----»', () => {
  assert.deepEqual(splitQuote('Да, начинаем.\n\n> Можно с 15?\n> Ирина'), {
    own: 'Да, начинаем.',
    quote: '> Можно с 15?\n> Ирина',
  });
  assert.equal(splitQuote('Ок\n\n7 дек. 2026 г., в 10:00, Ирина <i@x.ru> пишет:\n> Текст').own, 'Ок');
  assert.equal(splitQuote('Ok\nOn Mon, Dec 7, 2026 Irina <i@x.ru> wrote:\n> text').own, 'Ok');
  assert.equal(splitQuote('Да\n-----Original Message-----\nFrom: i@x.ru').own, 'Да');
  assert.deepEqual(splitQuote('Без цитаты\nвторая строка'), { own: 'Без цитаты\nвторая строка', quote: '' });
  assert.equal(quoteLine('Ирина <i@x.ru> пишет:\n>\n> Можно начать с 15?'), 'Можно начать с 15?');
});

test('ответ: отправителю; всем — без своего ящика и без повторов; на своё — тем же адресатам', () => {
  const incoming = {
    direction: 'incoming',
    mail: {
      from: { name: 'Ирина', address: 'irina@kedr.ru' },
      to: [
        { name: '', address: 'Sales@demo.ru' },
        { name: 'Олег', address: 'oleg@kedr.ru' },
      ],
      cc: [
        { name: '', address: 'irina@kedr.ru' },
        { name: 'Бух', address: 'buh@kedr.ru' },
      ],
    },
  };
  assert.deepEqual(replyPeople(incoming, false, 'sales@demo.ru'), { to: [incoming.mail.from], cc: [] });
  assert.deepEqual(
    replyPeople(incoming, true, 'sales@demo.ru').cc.map(p => p.address),
    ['oleg@kedr.ru', 'buh@kedr.ru'],
  );
  const outgoing = {
    direction: 'outgoing',
    mail: { from: { address: 'sales@demo.ru' }, to: [{ address: 'a@b.ru' }], cc: [] },
  };
  assert.deepEqual(replyPeople(outgoing, false, 'sales@demo.ru').to, [{ address: 'a@b.ru' }]);
  // адрес скрыт правами — человек остаётся по имени
  const hidden = { direction: 'incoming', mail: { from: { name: 'Ирина', address: '' }, to: [], cc: [] } };
  assert.equal(replyPeople(hidden, false, 'sales@demo.ru').to.length, 1);
});

test('тема ответа, подпись цепочки, адреса руками', () => {
  assert.equal(replySubject('КП'), 'Re: КП');
  assert.equal(replySubject('Re: КП'), 'Re: КП');
  assert.equal(replySubject(''), '');
  assert.equal(threadNote({ thread_count: 1 }), '');
  assert.equal(threadNote({ thread_count: 3, thread_subject: 'КП' }), 'ответ в переписке «КП», 3 письма');
  assert.equal(threadNote({ thread_count: 3, thread_subject: 'КП', thread_first: true }), '');
  assert.deepEqual(parseAddressInput('a@b.ru, <c@d.ru>; плохой'), { list: ['a@b.ru', 'c@d.ru'], bad: ['плохой'] });
});

test('окно чата: «Ответить» — ровно на выбранное письмо; его нет среди загруженных — ждём его, другим не подменяем', () => {
  const letters = [
    { id: 5, direction: 'incoming', contact_id: 1 },
    { id: 9, direction: 'outgoing', contact_id: 1 },
  ];
  const irina = { id: 1, name: 'Ирина' };
  const oleg = { id: 2, name: 'Олег' };
  // выбранное письмо в окне
  assert.deepEqual(mailDraftFor({ letters, reply: { id: 9, all: true } }), { reply: letters[1], all: true });
  // письмо старше загруженных 50: пока не загрузилось — черновика нет, последнее входящее не подставляется
  assert.equal(mailDraftFor({ letters, reply: { id: 2, all: false } }), null);
  const old = { id: 2, direction: 'incoming', contact_id: 1 };
  assert.deepEqual(mailDraftFor({ letters, reply: { id: 2, all: false }, loaded: old }), { reply: old, all: false });
  // загружено другое письмо — не годится
  assert.equal(mailDraftFor({ letters, reply: { id: 2 }, loaded: { id: 3 } }), null);
  // без выбора: письмо контакту из «+», иначе ответ на последнее входящее, иначе новое письмо контакту разговора
  assert.deepEqual(mailDraftFor({ letters, mailContact: oleg }), { contact: oleg });
  assert.deepEqual(mailDraftFor({ letters, mailContact: irina }), { reply: letters[0], all: false });
  assert.deepEqual(mailDraftFor({ letters: [], contact: irina }), { contact: irina });
  assert.equal(mailDraftFor({ letters: [] }), null);
});

// правило темы одно — у браузера и у сервера (до этого «Fwd:», «AW:» и пустая тема расходились)
test('тема ответа: одно правило для браузера и сервера', () => {
  assert.equal(replySubject, sharedReplySubject, 'браузер берёт общее правило');
  const actions = readFileSync(new URL('../server/comms/actions.js', import.meta.url), 'utf8');
  assert.match(actions, /import \{ replySubject \} from '\.\.\/\.\.\/src\/mail-subject\.js'/);
  assert.doesNotMatch(actions, /(const|function) replySubject\b/, 'у сервера нет своего правила');
  assert.equal(replySubject('  Счёт   на оплату '), 'Re: Счёт на оплату');
  assert.equal(replySubject('RE: Счёт'), 'RE: Счёт');
  assert.equal(replySubject('Ответ: Счёт'), 'Ответ: Счёт');
  assert.equal(replySubject('AW: Rechnung'), 'AW: Rechnung');
  assert.equal(replySubject('Re[2]: Счёт'), 'Re[2]: Счёт');
  assert.equal(replySubject('Fwd: Счёт'), 'Re: Fwd: Счёт');
  assert.equal(replySubject('Reestr'), 'Re: Reestr', '«Re» в начале слова — не приставка');
  assert.equal(replySubject(null), '');
  assert.equal(replySubject('я'.repeat(300)).length, 255);
});
