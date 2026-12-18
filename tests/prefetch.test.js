// Карточка сделки заранее: курсор задержался на сделке — карточка уже грузится и открывается
// сразу; запас свежий не дольше PREFETCH_MS, любая запись сбрасывает всё — после своей правки только новые данные.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PREFETCH_MS, prefetch, takePrefetched, forgetPrefetched } from '../src/prefetch.js';

test('запас карточек: один запрос, свежесть, сброс записью', async () => {
  let calls = 0,
    now = 1000;
  const load = async path => {
    calls++;
    return { path, n: calls };
  };
  const clock = () => now;
  prefetch('/deals/1', load, clock);
  prefetch('/deals/1', load, clock); // повторное наведение — без второго запроса
  assert.equal(calls, 1);
  assert.deepEqual(await takePrefetched('/deals/1', clock), { path: '/deals/1', n: 1 });
  assert.equal(await takePrefetched('/deals/1', clock), null, 'взятое из запаса не берётся второй раз');

  prefetch('/deals/2', load, clock);
  now += PREFETCH_MS + 1;
  assert.equal(await takePrefetched('/deals/2', clock), null, 'устаревшее не отдаётся');

  prefetch('/deals/3', load, clock);
  forgetPrefetched(); // запись (сохранили сделку, перенесли этап) — весь запас долой
  assert.equal(await takePrefetched('/deals/3', clock), null);

  // ошибка загрузки — не в запас: откроется обычным запросом
  prefetch(
    '/deals/4',
    async () => {
      throw new Error('сеть');
    },
    clock,
  );
  assert.equal(await takePrefetched('/deals/4', clock), null);
});
