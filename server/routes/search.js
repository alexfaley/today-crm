// Маршруты: поиск по CRM. Выдачу считает поток поиска (server/search-thread.js, server/search-run.js)
import { value, searchIndex } from '../core.js';
import { visibilityOf } from '../access/policy.js';
import { searchNothing, searchTermsFor } from '../access/present.js';
import { runSearchThread, SearchSupersededError } from '../search-thread.js';
import { sendHeavyError } from '../heavy-pool.js';
import { signedIn } from '../access/route-access.js';
// вкладка браузера (src/api.js): новый поиск заменяет прежний ждущий только из той же вкладки (server/search-thread.js)
const TAB = /^[A-Za-z0-9]{1,40}$/;
export default function registerSearchRoutes(app) {
  app.get('/api/search', signedIn, async (req, res, next) => {
    // видимость считает основной поток, поток поиска получает её готовой
    const vis = visibilityOf(req);
    // без see.contact_details слова с цифрами и почты из запроса выброшены: поиск по ним
    // не подтверждает чужой номер;
    // запрос только из них ничего не находит
    const asked = value(req.query.q, 120),
      q = searchTermsFor(vis, asked);
    if (searchNothing(asked, q))
      return res.json({ deals: [], contacts: [], companies: [], totals: { deals: 0, contacts: 0, companies: 0 } });
    // Поток читает только сохранённые правки. Подбор похожих слов тоже идёт в потоке.
    searchIndex.refresh();
    try {
      res.json(
        await runSearchThread(
          {
            query: { ...req.query },
            vis,
            q,
          },
          { user: req.user.id, tab: TAB.test(req.get('X-Tab') || '') ? req.get('X-Tab') : '' },
        ),
      );
    } catch (error) {
      // прежний поиск того же сотрудника, заменённый новым: ответ браузер уже не ждёт
      if (error instanceof SearchSupersededError) return res.status(409).json({ error: error.message });
      sendHeavyError(res, error, next);
    }
  });
}
