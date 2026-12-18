// Языки: t() без перевода отдаёт русскую строку, подстановки, падежи; язык и валюта установки,
// свой язык сотрудника.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t, tn, lang } from '../src/i18n.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('t(): русский по умолчанию, подстановки, падежи', () => {
  assert.equal(lang(), 'ru');
  assert.equal(t('Новая сделка'), 'Новая сделка');
  assert.equal(t('Показано {n} из {total}', { n: 5, total: 12 }), 'Показано 5 из 12');
  assert.equal(tn(1, 'сделка', 'сделки', 'сделок'), 'сделка');
  assert.equal(tn(3, 'сделка', 'сделки', 'сделок'), 'сделки');
  assert.equal(tn(11, 'сделка', 'сделки', 'сделок'), 'сделок');
  assert.equal(tn(22, 'сделка', 'сделки', 'сделок'), 'сделки');
});

test('язык и валюта установки, свой язык сотрудника', async () => {
  const { db, base, close } = await openServer('i18n');
  const call = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await call('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'admin-password-1' });
    // guests — приглашения гостей: без TODAY_CRM_GUESTS=1 выключены
    assert.deepEqual(await call('/settings'), {
      name: 'today CRM',
      lang: 'ru',
      currency: 'RUB',
      guests: false,
      public_url: '',
    });
    assert.deepEqual(await call('/settings', 'PATCH', { lang: 'sr' }), {
      name: 'today CRM',
      lang: 'sr',
      currency: 'RSD',
      guests: false,
      public_url: '',
    });
    assert.equal((await call('/settings', 'PATCH', { currency: 'EUR' })).currency, 'EUR');
    await call('/settings', 'PATCH', { lang: 'de' }, 400);
    await call('/settings', 'PATCH', { currency: 'GBP' }, 400);
    await call('/me/lang', 'PUT', { lang: 'en' });
    assert.equal((await call('/me')).lang, 'en');
    await call('/me/lang', 'PUT', { lang: 'xx' }, 400);
    await call('/me/lang', 'PUT', { lang: '' });
    assert.equal((await call('/me')).lang, '');
    // отчёт «Директору» — на языке из заголовка X-Lang, суммы — в валюте установки
    const pipeline = (await call('/pipelines'))[0];
    const day = new Date().toISOString().slice(0, 10);
    const report = lang =>
      fetch(`${base}/reports?pipeline_ids=${pipeline.id}&from=${day}&to=${day}`, {
        headers: { Cookie: call.cookie, 'X-Lang': lang },
      }).then(r => r.json());
    assert.equal((await report('en')).ceo.cards[0].title, 'New leads');
    assert.equal((await report('sr')).ceo.cards[0].title, 'Novi lidovi');
    assert.equal((await report('xx')).ceo.cards[0].title, 'Новые лиды');
    await call(
      '/users',
      'POST',
      {
        name: 'Ольга',
        email: 'o@example.test',
        password: 'olga-password-1',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );
    await call('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' });
    await call('/settings', 'PATCH', { lang: 'en' }, 403);
  } finally {
    await close();
  }
});

// сторож полноты: каждая строка интерфейса в t()/tr() и отчётов в L() переведена на оба языка
test('словари: у каждой строки есть английский и сербский перевод', async () => {
  const { collectKeys } = await import('../scripts/i18n-keys.mjs');
  const { default: en } = await import('../src/i18n/en.js');
  const { default: sr } = await import('../src/i18n/sr.js');
  const keys = collectKeys();
  assert.deepEqual(
    keys.filter(k => !en[k]),
    [],
    'нет английского перевода: node scripts/i18n-keys.mjs --missing en',
  );
  assert.deepEqual(
    keys.filter(k => !sr[k]),
    [],
    'нет сербского перевода: node scripts/i18n-keys.mjs --missing sr',
  );
  // подстановки {0}, {n} в переводе те же, что в русской строке
  const slots = s => (s.match(/\{\w+\}/g) || []).sort().join(',');
  for (const k of keys) {
    assert.equal(slots(en[k]), slots(k), `en: подстановки в «${k}»`);
    assert.equal(slots(sr[k]), slots(k), `sr: подстановки в «${k}»`);
  }
});

// история правок: имя записи, которой автор не видит, сервер пишет
// «скрытая запись» — на другом языке переводится внутри шаблонов, имена записей остаются как есть
test('«скрытая запись» в тексте события переводится, имена — нет', async () => {
  const { setLang, loadLang } = await import('../src/i18n.js');
  const { eventText } = await import('../src/event-text.js');
  setLang('en', { reload: false });
  try {
    await loadLang();
    assert.equal(
      eventText('Поле «Компания»: скрытая запись → ООО Ромашка'),
      'Field “Company”: hidden record → ООО Ромашка',
    );
    assert.equal(eventText('Контакт удалён из сделки: скрытая запись'), 'Contact removed from the deal: hidden record');
  } finally {
    setLang('ru', { reload: false });
  }
});
