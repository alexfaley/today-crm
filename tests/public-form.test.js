// Защита публичной формы заявок (план рисков п. 3): поле-ловушка, подписанная отметка времени, предел 300 в час
// на форму, склейка повторов. Подозрительные не теряются — уходят во вкладку «Под подозрением».
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { cookieClient, openServer } from './api-harness.mjs';

test('форма заявок: ловушка, отметка времени, предел в час, повторы, «не спам»', async () => {
  const { db, base, close } = await openServer('public-form');
  // ответ целиком (статус и данные), статус проверяет сам тест
  const client = cookieClient(base);
  const request = (path, method, body) => client.full(path, method, body, null);
  try {
    await request('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
    const pid = db.prepare('SELECT id FROM pipelines ORDER BY id LIMIT 1').get().id;
    const form = (await request(`/pipelines/${pid}/forms`, 'POST', { title: 'Сайт' })).data;
    const post = async body => {
      const saved = client.cookie;
      client.cookie = ''; // посетитель сайта без входа
      const r = await request(`/public/forms/${form.token}`, 'POST', body);
      client.cookie = saved;
      return r;
    };
    const secret = () => db.prepare("SELECT value FROM app_settings WHERE key='form_secret'").get().value;
    // отметка, как будто форму открыли ageMs назад
    const stampAgo = ageMs => {
      const ts = String(Date.now() - ageMs);
      return `${ts}.${createHmac('sha256', secret()).update(`${form.token}.${ts}`).digest('hex').slice(0, 32)}`;
    };
    const lead = phone => db.prepare('SELECT * FROM inbox_leads WHERE phone=?').get(phone);

    const { data: info } = await request(`/public/forms/${form.token}`);
    assert.match(info.stamp, /^\d{13}\.[0-9a-f]{32}$/);
    // ловушка — молча отброшена
    assert.equal((await post({ contact_name: 'Бот', phone: '+7 900 000-00-01', website_hidden: 'x' })).status, 201);
    assert.equal(lead('+7 900 000-00-01'), undefined);
    // нормальная отправка: форма открыта 5 секунд назад
    assert.equal((await post({ contact_name: 'Анна', phone: '+7 900 000-00-02', stamp: stampAgo(5000) })).status, 201);
    assert.equal(lead('+7 900 000-00-02').suspicious, '');
    // быстрее 2 секунд, без отметки, подделанная и старше суток — под подозрением с причиной
    await post({ contact_name: 'Быстрый', phone: '+7 900 000-00-03', stamp: info.stamp });
    assert.equal(lead('+7 900 000-00-03').suspicious, 'заполнена быстрее 2 секунд');
    await post({ contact_name: 'Без отметки', phone: '+7 900 000-00-04' });
    assert.equal(lead('+7 900 000-00-04').suspicious, 'без отметки формы');
    await post({
      contact_name: 'Подделка',
      phone: '+7 900 000-00-05',
      stamp: `${Date.now() - 9000}.${'0'.repeat(32)}`,
    });
    assert.equal(lead('+7 900 000-00-05').suspicious, 'без отметки формы');
    await post({ contact_name: 'Старая', phone: '+7 900 000-00-06', stamp: stampAgo(2 * 86400000) });
    assert.equal(lead('+7 900 000-00-06').suspicious, 'форма открыта больше суток назад');
    // повтор той же заявки за 10 минут — та же запись, счётчик повторов
    await post({ contact_name: 'Анна', phone: '8 (900) 000-00-02', stamp: stampAgo(5000) });
    assert.equal(lead('+7 900 000-00-02').repeats, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM inbox_leads WHERE contact_name=?').get('Анна').n, 1);
    // вкладки: «Новые» без подозрительных, «Под подозрением» — отдельно
    const tab = async state =>
      (await request(`/inbox?pipeline_id=${pid}&state=${state}&limit=100`)).data.map(x => x.contact_name).sort();
    assert.deepEqual(await tab('pending'), ['Анна']);
    assert.deepEqual(await tab('suspicious'), ['Без отметки', 'Быстрый', 'Подделка', 'Старая']);
    // «Это не спам» — в «Новые»
    assert.equal((await request(`/inbox/${lead('+7 900 000-00-03').id}/not-spam`, 'POST')).status, 200);
    assert.deepEqual(await tab('pending'), ['Анна', 'Быстрый']);
    // сверх 300 заявок с формы за час — под подозрением, даже с честной отметкой
    const add = db.prepare("INSERT INTO inbox_leads (pipeline_id,title,form_id,phone) VALUES (?,'x',?,?)");
    db.transaction(() => {
      for (let i = 0; i < 300; i++) add.run(pid, form.id, `+7 911 ${100000 + i}`);
    })();
    await post({ contact_name: 'Поток', phone: '+7 900 000-00-07', stamp: stampAgo(5000) });
    assert.equal(lead('+7 900 000-00-07').suspicious, 'больше 300 заявок с формы за час');
  } finally {
    await close();
  }
});
