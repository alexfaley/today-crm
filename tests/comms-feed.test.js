// Переписка сделки на экране: карточка несёт последние 30 записей,
// более ранние догружаются страницами. Новое сообщение обновляет карточку и сдвигает её окно на одну запись — прежняя
// самая старая запись карточки при этом не пропадает с экрана, если страница «раньше» уже загружена
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commsOnScreen, commsWithPage } from '../src/comms-feed.js';

const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: to - i }));
const ids = list => list.map(row => row.id);

test('страница «раньше», затем окно карточки сдвинулось: прежняя самая старая запись карточки на месте', () => {
  // карточка: 61…90, курсор 61; страница «раньше»: 31…60, следующий курсор 31
  const card = rows(61, 90);
  let kept = { items: [], before: undefined };
  const page = { items: rows(31, 60), before: 31 };
  kept = commsWithPage(commsOnScreen(card, kept.items), page);
  assert.deepEqual(ids(commsOnScreen(card, kept.items)), ids(rows(31, 90)));
  assert.equal(kept.before, 31);
  // пришло сообщение 91: карточка теперь 62…91, запись 61 из неё ушла
  const fresh = rows(62, 91);
  assert.deepEqual(ids(commsOnScreen(fresh, kept.items)), ids(rows(31, 91)), 'промежутка нет, 61 на месте');
});

test('записи без повторов и по убыванию номера; последняя страница — курсора нет', () => {
  const kept = commsWithPage(rows(5, 10), { items: rows(1, 6), before: null });
  assert.deepEqual(ids(kept.items), ids(rows(1, 10)));
  assert.equal(kept.before, null);
});
