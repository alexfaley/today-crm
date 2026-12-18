// today CRM: «Настройки → Интеграции → Звонки и переписка» Подключение — телефония или переписка: название, каналы,
// адрес мостика, воронка для заявок с незнакомых номеров, галочка «Перезвонить». Ключ мостика и секрет подписи
// показываются один раз — общей плашкой экрана интеграций (onReveal). Вид «Почта»: адрес ящика, общий
// или личный ящик сотрудника, галочка «письма от новых людей — заявкой»; пароль ящика живёт только в мостике.
import { accountStatus, assignable } from './access.js';
import { t } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import Select from './Select.jsx';
import { Add, Call, Delete, Email, Refresh, Send } from './icons.jsx';

// готовые каналы переписки; свой канал добавляется кодом и подписью
const PRESET_CHANNELS = [
  { code: 'whatsapp', title: 'WhatsApp' },
  { code: 'telegram', title: 'Telegram' },
  { code: 'sms', title: 'SMS' },
];
const CODE = /^[a-z0-9_-]{1,32}$/;
const KIND_TITLES = { telephony: t('Телефония'), messaging: t('Переписка'), mail: t('Почта') };

// время базы (UTC, «ГГГГ-ММ-ДД ЧЧ:ММ:СС») — «5 мин назад»
function ago(value) {
  const at = Date.parse(String(value).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(at)) return '';
  const min = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (min < 1) return t('только что');
  if (min < 60) return t('{0} мин назад', { 0: min });
  const hours = Math.round(min / 60);
  if (hours < 24) return t('{0} ч назад', { 0: hours });
  return t('{0} дн назад', { 0: Math.round(hours / 24) });
}

// название воронки; воронка в архиве — с пометкой
const pipelineTitle = pipeline => (pipeline.archived_at ? t('{0} (в архиве)', { 0: pipeline.name }) : pipeline.name);

const emptyForm = pipelines => ({
  id: null,
  name: '',
  kind: 'telephony',
  channels: [],
  daily_limit: '',
  sender_ids: [],
  url: '',
  pipeline_id: String(pipelines.find(pipeline => !pipeline.archived_at)?.id ?? ''),
  missed_task: true,
  active: true,
  mailbox: '',
  personal: false,
  owner_id: '',
  inbox_unknown: true,
});

function LinkRow({ link, pipelines, busy, onEdit }) {
  const pipeline = pipelines.find(item => item.id === link.pipeline_id);
  const broken = !link.url ? t('нет адреса мостика') : link.key_revoked_at || !link.key_prefix ? t('нет ключа') : '';
  const parts = [
    link.last_used_at ? t('последнее событие {0}', { 0: ago(link.last_used_at) }) : t('событий ещё не было'),
    link.kind === 'telephony'
      ? t('телефония')
      : link.kind === 'mail'
        ? [link.mailbox, link.personal ? t('личный ящик') : t('общий ящик')].join(' · ')
        : t('каналы: {0}', {
            0: link.channels
              .map(channel =>
                [channel.title, accountStatus(channel), channel.status_at && ago(channel.status_at)]
                  .filter(Boolean)
                  .join(' · '),
              )
              .join(', '),
          }),
    link.daily_limit &&
      t('До 00:00 по Москве осталось сообщений: {0} из {1}', { 0: link.remaining, 1: link.daily_limit }),
    link.kind === 'mail' && !link.inbox_unknown
      ? ''
      : pipeline
        ? pipeline.archived_at
          ? t('заявки с незнакомых номеров → «{0}» (в архиве)', { 0: pipeline.name })
          : t('заявки с незнакомых номеров → «{0}»', { 0: pipeline.name })
        : '',
    link.kind === 'telephony' && link.missed_task ? t('пропущенный звонок ставит задачу «Перезвонить»') : '',
  ].filter(Boolean);
  const Icon = link.kind === 'telephony' ? Call : link.kind === 'mail' ? Email : Send;
  return (
    <div className="integrations-row">
      <div>
        <strong>
          <Icon size="sm" /> {link.name}
        </strong>
        <small>
          <span className={`integrations-status ${link.active && !broken ? 'delivered' : 'failed'}`}>
            {link.active ? (link.kind === 'messaging' ? t('Включено') : t('Работает')) : t('Выключено')}
            {broken ? ` · ${broken}` : ''}
          </span>{' '}
          · {parts.join(' · ')}
        </small>
      </div>
      <button type="button" className="btn" disabled={busy} onClick={() => onEdit(link)}>
        {t('Настроить')}
      </button>
    </div>
  );
}

export default function CommsLinks({ api, onError, onReveal, onChanged }) {
  const [links, setLinks] = useState([]),
    [pipelines, setPipelines] = useState([]),
    [users, setUsers] = useState([]),
    [form, setForm] = useState(null),
    [custom, setCustom] = useState({ code: '', title: '' }),
    // свои каналы, показанные в форме: снятый флажок не убирает канал из списка, пока форма открыта
    [ownChannels, setOwnChannels] = useState([]),
    [busy, setBusy] = useState(false);
  const load = async () => {
    const [newLinks, newPipelines, newUsers] = await Promise.all([
      api('/integrations/links'),
      api('/pipelines'),
      api('/users'),
    ]);
    setLinks(newLinks);
    // владелец личного ящика — сотрудник, гостю ящик не дают
    setUsers(assignable(newUsers));
    // все видимые воронки: архивная нужна, чтобы показать её у подключения; выбрать можно только рабочую
    setPipelines(newPipelines);
  };
  const loadFirst = useEffectEvent(() => load().catch(onError));
  useEffect(() => {
    loadFirst();
  }, []);
  const action = async work => {
    setBusy(true);
    try {
      await work();
      await load();
      onChanged?.();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const patch = changes => setForm(old => ({ ...old, ...changes }));
  const isPreset = channel => PRESET_CHANNELS.some(preset => preset.code === channel.code);
  const open = link => {
    setCustom({ code: '', title: '' });
    setOwnChannels(link ? link.channels.filter(channel => !isPreset(channel)) : []);
    setForm(
      link
        ? {
            id: link.id,
            name: link.name,
            kind: link.kind,
            channels: link.channels,
            daily_limit: link.daily_limit ?? '',
            sender_ids: link.sender_ids ?? [],
            url: link.url,
            pipeline_id: String(link.pipeline_id ?? ''),
            missed_task: !!link.missed_task,
            active: !!link.active,
            mailbox: link.mailbox || '',
            personal: !!link.personal,
            owner_id: String(link.owner_id ?? ''),
            inbox_unknown: link.inbox_unknown !== false,
          }
        : emptyForm(pipelines),
    );
  };
  // список выбора каналов: готовые и свои, добавленные или сохранённые в подключении
  const channelChoices = [...PRESET_CHANNELS, ...ownChannels];
  const toggleChannel = channel =>
    patch({
      channels: form.channels.some(item => item.code === channel.code)
        ? form.channels.filter(item => item.code !== channel.code)
        : [...form.channels, channel],
    });
  const customCode = custom.code.trim().toLowerCase(),
    customTitle = custom.title.trim();
  const customOk = CODE.test(customCode) && customTitle && !channelChoices.some(item => item.code === customCode);
  const addCustom = () => {
    if (!customOk) return;
    const channel = { code: customCode, title: customTitle };
    setOwnChannels(old => [...old, channel]);
    patch({ channels: [...form.channels, channel] });
    setCustom({ code: '', title: '' });
  };
  const save = event => {
    event.preventDefault();
    const body = {
      name: form.name,
      channels: form.kind === 'messaging' ? form.channels : [],
      ...(form.kind === 'messaging' && {
        daily_limit: form.daily_limit === '' ? null : Number(form.daily_limit),
        sender_ids: form.sender_ids,
      }),
      url: form.url,
      pipeline_id: Number(form.pipeline_id),
      missed_task: form.missed_task,
      active: form.active,
      ...(form.kind === 'mail'
        ? {
            mailbox: form.mailbox,
            personal: form.personal,
            owner_id: form.personal ? Number(form.owner_id) || null : null,
            inbox_unknown: !form.personal && form.inbox_unknown,
          }
        : {}),
    };
    void action(async () => {
      if (form.id) {
        const saved = await api(`/integrations/links/${form.id}`, { method: 'PATCH', body });
        if (saved.secret) onReveal([{ label: t('Секрет подписи webhook'), value: saved.secret }]);
      } else {
        const made = await api('/integrations/links', { method: 'POST', body: { ...body, kind: form.kind } });
        onReveal([
          { label: t('Ключ API для мостика'), value: made.token },
          { label: t('Секрет подписи webhook'), value: made.secret },
        ]);
      }
      setForm(null);
    });
  };
  const pipelineLive = pipelines.some(pipeline => String(pipeline.id) === form?.pipeline_id && !pipeline.archived_at);
  const editing = form?.id ? links.find(link => link.id === form.id) : null;
  const rotateKey = () => {
    if (window.confirm(t('Выпустить новый ключ? Прежний перестанет работать сразу.')))
      void action(async () => {
        const result = await api(`/integrations/links/${form.id}/rotate-key`, { method: 'POST' });
        onReveal([{ label: t('Новый ключ API для мостика'), value: result.token }]);
      });
  };
  const rotateSecret = () => {
    if (window.confirm(t('Поменять секрет? Старые подписи больше не пройдут проверку.')))
      void action(async () => {
        const result = await api(`/integrations/webhooks/${editing.webhook_endpoint_id}/rotate-secret`, {
          method: 'POST',
        });
        onReveal([{ label: t('Новый секрет подписи webhook'), value: result.secret }]);
      });
  };
  const remove = () => {
    if (
      window.confirm(
        t(
          'Удалить подключение? Ключ мостика отзовётся. Подключение со звонками или сообщениями удалить нельзя, его выключают.',
        ),
      )
    )
      void action(async () => {
        await api(`/integrations/links/${form.id}`, { method: 'DELETE' });
        setForm(null);
      });
  };
  return (
    <section className="settings-card integrations-card">
      <div className="settings-card-title">
        <div>
          <h2>{t('Звонки и переписка')}</h2>
          <p>
            {t(
              'Сервис подключается мостиком: CRM выдаёт ему ключ, мостик присылает звонки и сообщения и получает «Позвонить» и «Написать» на свой адрес.',
            )}
          </p>
        </div>
        {!form && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => open(null)}>
            <Add size="sm" /> {t('Подключить сервис')}
          </button>
        )}
      </div>
      {form && (
        <form onSubmit={save} className="integrations-form">
          <label>
            {t('Название')}
            <input
              className="field required-hint"
              value={form.name}
              onChange={event => patch({ name: event.target.value })}
              maxLength={120}
              placeholder={t('Например, телефония отдела продаж')}
              required
            />
          </label>
          <label>
            {t('Вид')}
            <Select
              className="field"
              aria-label={t('Вид')}
              value={form.kind}
              disabled={!!form.id}
              onChange={event => patch({ kind: event.target.value })}
            >
              <option value="telephony">{KIND_TITLES.telephony}</option>
              <option value="messaging">{KIND_TITLES.messaging}</option>
              <option value="mail">{KIND_TITLES.mail}</option>
            </Select>
          </label>
          {form.kind === 'mail' && (
            <>
              <label>
                {t('Адрес ящика')}
                <input
                  className="field required-hint"
                  type="email"
                  value={form.mailbox}
                  onChange={event => patch({ mailbox: event.target.value })}
                  maxLength={255}
                  placeholder="sales@example.com"
                  required
                />
                <small>{t('Пароль ящика вводится только в настройках мостика, CRM его не хранит.')}</small>
              </label>
              <fieldset>
                <legend>{t('Чей ящик')}</legend>
                <label>
                  <input
                    type="radio"
                    className="check"
                    name="mail-owner"
                    checked={!form.personal}
                    onChange={() => patch({ personal: false })}
                  />
                  {t('Общий: письма видят все, кому видна сделка')}
                </label>
                <label>
                  <input
                    type="radio"
                    className="check"
                    name="mail-owner"
                    checked={form.personal}
                    onChange={() => patch({ personal: true })}
                  />
                  {t('Личный: в CRM попадают только письма людей из CRM, писать может только владелец')}
                </label>
              </fieldset>
              {form.personal ? (
                <label>
                  {t('Владелец ящика')}
                  <Select
                    className="field"
                    aria-label={t('Владелец ящика')}
                    value={form.owner_id}
                    required
                    onChange={event => patch({ owner_id: event.target.value })}
                  >
                    <option value="">{t('Выберите сотрудника')}</option>
                    {users.map(user => (
                      <option key={user.id} value={String(user.id)}>
                        {user.name}
                      </option>
                    ))}
                  </Select>
                </label>
              ) : (
                <label>
                  <input
                    type="checkbox"
                    className="check"
                    checked={form.inbox_unknown}
                    onChange={event => patch({ inbox_unknown: event.target.checked })}
                  />
                  {t('Письма от новых людей — заявкой во «Входящие»')}
                </label>
              )}
            </>
          )}
          {form.kind === 'messaging' && (
            <fieldset>
              <legend>{t('Каналы')}</legend>
              {channelChoices.map(channel => (
                <label key={channel.code}>
                  <input
                    type="checkbox"
                    className="check"
                    checked={form.channels.some(item => item.code === channel.code)}
                    onChange={() => toggleChannel(channel)}
                  />
                  {channel.title}
                </label>
              ))}
              <input
                className="field"
                aria-label={t('Код канала')}
                placeholder={t('код, например max')}
                value={custom.code}
                maxLength={32}
                onChange={event => setCustom(old => ({ ...old, code: event.target.value }))}
              />
              <input
                className="field"
                aria-label={t('Подпись канала')}
                placeholder={t('подпись, например MAX')}
                value={custom.title}
                maxLength={40}
                onChange={event => setCustom(old => ({ ...old, title: event.target.value }))}
              />
              <button type="button" className="btn" disabled={!customOk} onClick={addCustom}>
                <Add size="sm" /> {t('Добавить канал')}
              </button>
            </fieldset>
          )}
          {form.kind === 'messaging' && (
            <>
              <label>
                {t('Исходящих сообщений в сутки')}
                <input
                  className="field"
                  type="number"
                  min="1"
                  step="1"
                  value={form.daily_limit}
                  placeholder={t('Без лимита')}
                  onChange={event => patch({ daily_limit: event.target.value })}
                />
                {editing?.daily_limit && (
                  <small>
                    {t('До 00:00 по Москве осталось сообщений: {0} из {1}', {
                      0: editing.remaining,
                      1: editing.daily_limit,
                    })}
                  </small>
                )}
              </label>
              <fieldset>
                <legend>{t('Кто может писать с аккаунта')}</legend>
                <small>
                  {t('Если никого не выбрать, писать смогут все с правом отправки. Доступ к истории не изменится.')}
                </small>
                {[
                  ...users,
                  ...form.sender_ids
                    .filter(id => !users.some(user => user.id === id))
                    .map(id => ({ id, name: t('Недоступный сотрудник №{0}', { 0: id }) })),
                ].map(user => (
                  <label key={user.id}>
                    <input
                      type="checkbox"
                      className="check"
                      checked={form.sender_ids.includes(user.id)}
                      onChange={event =>
                        patch({
                          sender_ids: event.target.checked
                            ? [...form.sender_ids, user.id]
                            : form.sender_ids.filter(id => id !== user.id),
                        })
                      }
                    />
                    {user.name}
                  </label>
                ))}
              </fieldset>
            </>
          )}
          <label>
            {t('Адрес мостика')}
            <input
              className="field required-hint"
              type="url"
              value={form.url}
              onChange={event => patch({ url: event.target.value })}
              placeholder="https://bridge.example.com/crm"
              required
            />
          </label>
          <label>
            {t('Воронка')}
            <Select
              className="field"
              aria-label={t('Воронка')}
              value={form.pipeline_id}
              required
              onChange={event => patch({ pipeline_id: event.target.value })}
            >
              {pipelines.map(pipeline => (
                // архивная воронка не выбирается, но видна, если стоит у подключения (Select показывает текущую)
                <option key={pipeline.id} value={String(pipeline.id)} disabled={!!pipeline.archived_at}>
                  {pipelineTitle(pipeline)}
                </option>
              ))}
            </Select>
            {!pipelineLive && form.pipeline_id !== '' && (
              <small className="integrations-error">{t('Воронка в архиве: выберите другую.')}</small>
            )}
          </label>
          {(form.kind === 'telephony' || form.id) && (
            <fieldset>
              {form.kind === 'telephony' && (
                <label>
                  <input
                    type="checkbox"
                    className="check"
                    checked={form.missed_task}
                    onChange={event => patch({ missed_task: event.target.checked })}
                  />
                  {t('Задача «Перезвонить» на пропущенный звонок')}
                </label>
              )}
              {form.id && (
                <label>
                  <input
                    type="checkbox"
                    className="check"
                    checked={form.active}
                    onChange={event => patch({ active: event.target.checked })}
                  />
                  {t('Включено')}
                </label>
              )}
            </fieldset>
          )}
          <div className="integrations-actions">
            <button
              className="btn btn-primary"
              disabled={
                busy ||
                !pipelineLive ||
                (form.kind === 'messaging' && !form.channels.length) ||
                (form.kind === 'mail' && form.personal && !form.owner_id)
              }
            >
              {form.id ? t('Сохранить') : t('Подключить')}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setForm(null)}>
              {t('Отмена')}
            </button>
            {form.id && (
              <>
                <button type="button" className="btn" disabled={busy} onClick={rotateKey}>
                  <Refresh size="sm" /> {t('Выпустить ключ заново')}
                </button>
                {editing?.webhook_endpoint_id && (
                  <button type="button" className="btn" disabled={busy} onClick={rotateSecret}>
                    {t('Сменить секрет')}
                  </button>
                )}
                <button type="button" className="btn btn-danger" disabled={busy} onClick={remove}>
                  <Delete size="sm" /> {t('Удалить')}
                </button>
              </>
            )}
          </div>
        </form>
      )}
      <div className="integrations-list">
        {links.map(link => (
          <LinkRow key={link.id} link={link} pipelines={pipelines} busy={busy} onEdit={open} />
        ))}
        {!links.length && <p className="integrations-empty">{t('Подключений пока нет.')}</p>}
      </div>
    </section>
  );
}
