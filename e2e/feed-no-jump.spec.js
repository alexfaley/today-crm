// Лента сделки не дёргается: курсор в форме — задачи в полоске; повели ленту вверх — форма
// сворачивается, задачи раскрываются ниже видимого, лента не тянет себя обратно вниз.
// Кто сдвинул ленту (src/DealPage.jsx, эффект ленты): рукой — любой сдвиг в пределах 300 мс после колеса,
// пальца, клавиш или нажатия на саму ленту и сдвиг в ту же сторону, куда вели, в пределах 1,5 с. Остальное двигает
// страница: прижим браузера к новому низу ничего не меняет, сдвиг страницы вниз прижимает ленту, только если довёл
// её до самого низа, отпускает ленту только сдвиг страницы вверх далеко от низа.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

// расстояние ленты от низа; пока лента не прокручивается (узкая раскладка), — заведомо больше 48
const atScrollBottom = el =>
  el.scrollHeight > el.clientHeight + 200 ? el.scrollHeight - el.scrollTop - el.clientHeight : 1e9;

test('прокрутка вверх при курсоре в форме: без скачка к низу ленты', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Без скачка'), first.id);
  const day = n => new Date(Date.now() + n * 86400000).toISOString();
  for (let i = 1; i <= 25; i++) await api.post(`/api/deals/${deal.id}/notes`, { body: `Примечание ${i}` });
  for (const n of [2, 3, 4, 5, 6, 7])
    await api.post('/api/tasks', { title: `Задача ${n}`, deal_id: deal.id, due_at: day(n) });
  await page.goto(`/deals/${deal.id}`);
  const feed = page.locator('.timeline-scroll'),
    box = page.locator('.deal-open-tasks-box'),
    form = page.locator('form.deal-compose');
  await expect(box).toBeVisible();
  // ждём ленту с прокруткой у низа: под нагрузкой WebKit не сразу ставит ширину окна, и на узкой раскладке лента
  // без своей прокрутки (top 0) прошла бы ожидание «у низа» до того, как стала прокручиваемой
  await expect.poll(() => feed.evaluate(atScrollBottom)).toBeLessThan(48);
  await form.locator('.deal-compose-line-text').click();
  await expect(box).toHaveClass(/is-folded/);
  await page.waitForTimeout(400);
  // крутим вверх колесом и следим за положением ленты: оно только уменьшается, к низу лента не возвращается
  await feed.hover();
  const tops = [];
  // мелкие шаги, как у тачпада: первые пикселы лента ещё «у низа»
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, -10);
    await page.waitForTimeout(30);
    tops.push(await feed.evaluate(el => el.scrollTop));
  }
  await page.waitForTimeout(500);
  tops.push(await feed.evaluate(el => el.scrollTop));
  for (let i = 1; i < tops.length; i++)
    expect(tops[i], `шаг ${i}: ${tops.join(', ')}`).toBeLessThanOrEqual(tops[i - 1]);
  await expect(form).toHaveClass(/is-folded/);
  expect(await feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(100);
});

// Сдвиг, которым браузер прижимает ленту к новому низу (лента выросла или низ сжался), — не прокрутка.
// До этой правки сдвиг относили к человеку или к странице только по 300 мс после колеса или щелчка: на медленной
// машине (WebKit в CI) отпущенная лента снова прижималась к низу и прыгала вниз, когда раскрывались задачи,
// а прижатая отпускалась после щелчка в форму и оставалась выше низа (e2e/open-tasks.spec.js:62). Низ ленты сжимаем
// сами: блок задач скрыт и показан снова; паузы длиннее окон 300 мс и 1,5 с, проверка не зависит от скорости машины
async function feedWithTasks(page, api) {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Прижим к низу'), first.id);
  const day = n => new Date(Date.now() + n * 86400000).toISOString();
  for (let i = 1; i <= 25; i++) await api.post(`/api/deals/${deal.id}/notes`, { body: `Примечание ${i}` });
  for (const n of [2, 3, 4, 5, 6, 7])
    await api.post('/api/tasks', { title: `Задача ${n}`, deal_id: deal.id, due_at: day(n) });
  await page.goto(`/deals/${deal.id}`);
  const feed = page.locator('.timeline-scroll'),
    box = page.locator('.deal-open-tasks-box');
  await expect(box).toBeVisible();
  // ждём ленту с прокруткой у низа: под нагрузкой WebKit не сразу ставит ширину окна, и на узкой раскладке лента
  // без своей прокрутки (top 0) прошла бы ожидание «у низа» до того, как стала прокручиваемой
  await expect.poll(() => feed.evaluate(atScrollBottom)).toBeLessThan(48);
  // сжать низ ленты и вернуть: браузер прижимает ленту к новому низу, потом низ снова вырастает. Высоту возвращаем,
  // когда лента уже обработала событие прижима: иначе на занятой машине оно приходит после возврата высоты
  const squeeze = async () => {
    await box.evaluate(
      node =>
        new Promise(done => {
          const el = node.closest('.timeline-scroll');
          el.addEventListener('scroll', () => requestAnimationFrame(done), { once: true });
          setTimeout(done, 3000);
          node.style.display = 'none';
        }),
    );
    expect(await feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
    await box.evaluate(node => (node.style.display = ''));
    await page.waitForTimeout(400);
  };
  const fromBottom = () => feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  return { feed, squeeze, fromBottom };
}

test('ленту отпустили колесом, низ сжался и вырос — лента не прыгает к низу', async ({ page, api }) => {
  const { feed, squeeze } = await feedWithTasks(page, api);
  await feed.hover();
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -10);
  await page.waitForTimeout(600);
  const before = await feed.evaluate(el => el.scrollTop);
  await squeeze();
  expect(await feed.evaluate(el => el.scrollTop)).toBeLessThanOrEqual(before);
});

test('лента у низа, нажатие на ленту и сразу сжатие низа — лента остаётся у низа', async ({ page, api }) => {
  const { feed, squeeze, fromBottom } = await feedWithTasks(page, api);
  // нажатие на саму ленту (её полосу прокрутки) — признак прокрутки рукой на 300 мс; прижим к низу сразу после него
  // ленту не отпускает. Щелчок в форму прокруткой не считается вовсе (src/DealPage.jsx, takeOver)
  await feed.dispatchEvent('pointerdown');
  await squeeze();
  await expect.poll(fromBottom).toBeLessThan(48);
});

test('отпущенная лента без руки доехала до самого низа — снова прижата к низу', async ({ page, api }) => {
  const { feed, squeeze, fromBottom } = await feedWithTasks(page, api);
  await feed.hover();
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -10);
  await expect.poll(fromBottom).toBeGreaterThan(20);
  // окно руки (1,5 с) прошло: дальше ленту ведёт страница, как инерция пальца или переход к карточке у низа
  await page.waitForTimeout(1600);
  await feed.evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
  await page.waitForTimeout(400);
  // прижатая лента идёт за выросшим низом; отпущенная осталась бы выше него на высоту блока задач
  await squeeze();
  await expect.poll(fromBottom).toBeLessThan(2);
});

// палец: сторону берём из touchmove (палец вниз — лента вверх). Событие прокрутки после свайпа опоздало дольше 300 мс,
// но идёт в сторону свайпа — это рука: пустая форма сворачивается. В WebKit на macOS конструктора Touch нет, поэтому
// события пальца — простые Event с полем touches: лента читает из них только clientY
test('палец повёл ленту вверх, прокрутка опоздала — это рука, форма сворачивается', async ({ page, api }) => {
  const { feed, fromBottom } = await feedWithTasks(page, api);
  const form = page.locator('form.deal-compose');
  await form.locator('.deal-compose-line-text').click();
  await expect(form).not.toHaveClass(/is-folded/);
  await expect.poll(fromBottom).toBeLessThan(48);
  await page.waitForTimeout(400);
  await feed.evaluate(el => {
    const finger = (type, clientY) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, 'touches', { value: [{ clientY }] });
      el.dispatchEvent(event);
    };
    finger('touchstart', 300);
    finger('touchmove', 330);
    finger('touchmove', 360);
  });
  await page.waitForTimeout(600);
  await feed.evaluate(el => el.scrollBy({ top: -200, behavior: 'instant' }));
  await expect(form).toHaveClass(/is-folded/);
});
