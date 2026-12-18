// Пружинка у края прокрутки (src/use-spring-scroll.js), как в Safari на iPhone
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rubber, unrubber, springAt, wheelTracker, REACH, REFRESH_AT } from '../src/use-spring-scroll.js';

test('пружинка: сопротивление iOS — растёт к краю, дальше высоты области не тянется', () => {
  const size = 400;
  const small = rubber(20, size);
  assert.ok(small > 10 && small < 11, 'первые пиксели — около половины');
  assert.ok(rubber(400, size) - rubber(380, size) < small / 2, 'у края тянется туже');
  assert.ok(rubber(1e6, size) < size);
  assert.equal(rubber(-20, size), -small);
  assert.ok(Math.abs(unrubber(rubber(150, size), size) - 150) < 1e-6, 'обратная функция');
});

test('пружинка: возврат без перелёта за 0,4 с', () => {
  const x0 = 60;
  let prev = x0;
  for (let t = 16; t <= 400; t += 16) {
    const x = springAt(x0, 0, t);
    assert.ok(x >= 0 && x <= prev, `монотонно к нулю без перелёта (t=${t})`);
    prev = x;
  }
  assert.ok(springAt(x0, 0, 400) < 0.5);
  // отскок от края по инерции: уходит и возвращается
  const peak = Math.max(...Array.from({ length: 40 }, (_, i) => springAt(0, 1.2, i * 8)));
  assert.ok(peak > 10 && peak < 40);
  assert.ok(Math.abs(springAt(0, 1.2, 500)) < 0.5);
});

// «слишком длинный ход»; колёсико обновления — на понятном натяжении
test('пружинка: ход у окна короткий, до колёсика дотягивается одним свайпом', () => {
  assert.ok(rubber(1e6, REACH) < REACH);
  assert.ok(rubber(300, REACH) < 80, 'сильный свайп тачпадом — не дальше 80 px');
  assert.ok(rubber(250, REACH) > REFRESH_AT, 'уверенный свайп дотягивает до обновления');
  assert.ok(rubber(60, REACH) < REFRESH_AT, 'лёгкое касание не обновляет');
});

// «если несколько раз подряд сделать свайп… она запускается не каждый раз»
test('пружинка: новый свайп посреди хвоста инерции узнаётся сразу', () => {
  const track = wheelTracker();
  let now = 0;
  const feed = deltas => deltas.map(d => track(d, (now += 16)));
  assert.ok(feed([-4])[0].fresh, 'первое событие — новый жест');
  feed([-10, -30]);
  const tail = feed([-28, -24, -18, -12, -8, -5, -3, -2]);
  assert.ok(tail.at(-1).fading >= 4, 'затухание — инерция');
  assert.ok(!tail.some(r => r.fresh), 'инерция — не новый жест');
  const again = feed([-3, -7]);
  assert.ok(again[1].fresh, 'дельты снова растут — палец ведёт новый свайп');
  assert.ok(feed([5])[0].fresh, 'смена стороны — новый жест');
  now += 200;
  assert.ok(track(5, now).fresh, 'после паузы — новый жест');
});

// колёсико после обновления «в 2-3 раза быстрее должно уходить»
test('пружинка: колёсико уходит втрое быстрее обычного возврата', () => {
  const w = 0.0193 * 2.5;
  assert.ok(springAt(40, 0, 170, w) < 0.5, 'с высоты колёсика — на место меньше чем за 0,17 с');
  assert.ok(springAt(40, 0, 170) > 5, 'обычная пружина за это время ещё в пути');
});

// «пружинка снизу — сделай её ход минимальным, чуть-чуть должны биться задачки об нижний край»
test('пружинка: у нижнего края ход минимальный', async () => {
  const { REACH_BOTTOM, BOUNCE_BOTTOM } = await import('../src/use-spring-scroll.js');
  assert.ok(Math.abs(rubber(-1000, REACH_BOTTOM)) < 16, 'сильный свайп — не дальше 16 px');
  assert.ok(Math.abs(rubber(-60, REACH_BOTTOM)) > 5, 'лёгкий свайп всё же заметен');
  const peak = Math.max(...Array.from({ length: 60 }, (_, i) => Math.abs(springAt(0, -BOUNCE_BOTTOM, i * 4))));
  assert.ok(peak > 4 && peak <= 8, `отскок по инерции — несколько пикселей (${peak.toFixed(1)})`);
});
