import { money } from './money.js';
import { t, intlLocale } from './i18n.js';
import { useState } from 'react';
import { Undo } from './icons.jsx';
import './trash.css';
import ListMore from './ListMore.jsx';
import { usePagedList } from './paged-list.js';

const LIST_URL = { deal: '/trash/deals', task: '/trash/tasks' };
const RESTORE_COLLECTION = { deal: 'deals', task: 'tasks', contact: 'contacts', company: 'companies' };

export default function TrashDeals({ api, onError, onRefresh }) {
  const [busy, setBusy] = useState(null);
  const [kind, setKind] = useState('deal');
  // удалённые записи страницами по 100, сначала удалённые последними
  const list = usePagedList(LIST_URL[kind] ?? `/trash/entities?kind=${kind}`);
  const deals = list.ready ? list.items : [];
  async function restore(id) {
    setBusy(id);
    try {
      await api(`/${RESTORE_COLLECTION[kind] ?? 'companies'}/${id}/restore`, { method: 'POST' });
      await Promise.all([list.reload(), onRefresh()]);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="settings-body">
      <div className="settings-section-heading">
        <div>
          <h2>{t('Корзина')}</h2>
          <p>{t('Удалённые записи можно вернуть вместе с задачами, заметками и файлами.')}</p>
        </div>
      </div>
      <div className="trash-tabs">
        {[
          ['deal', t('Сделки')],
          ['task', t('Задачи')],
          ['contact', t('Контакты')],
          ['company', t('Компании')],
        ].map(([key, label]) => (
          <button key={key} className={kind === key ? 'active' : ''} onClick={() => setKind(key)}>
            {label}
          </button>
        ))}
      </div>
      <section className="settings-card trash-card">
        <div className={'trash-head ' + (kind === 'deal' ? '' : 'trash-entity-row')}>
          <span>
            {kind === 'deal'
              ? t('СДЕЛКА')
              : kind === 'task'
                ? t('ЗАДАЧА')
                : kind === 'contact'
                  ? t('КОНТАКТ')
                  : t('КОМПАНИЯ')}
          </span>
          {kind === 'deal' && (
            <>
              <span>{t('ЭТАП')}</span>
              <span>{t('БЮДЖЕТ')}</span>
            </>
          )}
          <span>{t('УДАЛЕНА')}</span>
          <span></span>
        </div>
        {deals.map(deal => (
          <div className={'trash-row ' + (kind === 'deal' ? '' : 'trash-entity-row')} key={deal.id}>
            <strong>{deal.name}</strong>
            {kind === 'deal' && (
              <>
                <span>{deal.stage_name}</span>
                <span>{money(deal.price)}</span>
              </>
            )}
            <span>{new Date(deal.deleted_at.replace(' ', 'T')).toLocaleString(intlLocale())}</span>
            <button disabled={busy !== null} onClick={() => restore(deal.id)}>
              <Undo size="sm" /> {t('Восстановить')}
            </button>
          </div>
        ))}
        <ListMore shown={deals.length} total={list.total} loading={list.loading} onMore={list.more} />
        {list.ready && deals.length === 0 && <div className="trash-empty">{t('Корзина пуста')}</div>}
        {list.error && <div className="trash-empty">{list.error}</div>}
      </section>
    </div>
  );
}
