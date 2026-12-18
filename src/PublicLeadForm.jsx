import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { Done, Send } from './icons.jsx';
import todayLogo from './assets/today-favicon.svg';
import './public-form.css';

export default function PublicLeadForm({ token, api }) {
  const [title, setTitle] = useState(''),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [sent, setSent] = useState(false),
    [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    title: '',
    contact_name: '',
    company_name: '',
    phone: '',
    email: '',
    website: '',
    message: '',
    website_hidden: '',
  });
  // подписанная отметка времени открытия формы: без неё или при отправке быстрее 2 с заявка уходит «под подозрение»
  const [stamp, setStamp] = useState('');
  useEffect(() => {
    api('/public/forms/' + token)
      .then(x => {
        setTitle(x.title);
        setStamp(x.stamp || '');
        setLoading(false);
      })
      .catch(err => {
        setError(err.message);
        setLoading(false);
      });
  }, [api, token]);
  const submit = async e => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/public/forms/' + token, { method: 'POST', body: { ...form, stamp } });
      setSent(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const logo = <img className="public-form-logo" src={todayLogo} alt="today CRM" />;
  if (loading)
    return (
      <div className="public-form-wrap">
        <div className="public-form-card" role="status">
          {logo}
          {t('Загружаем форму…')}
        </div>
      </div>
    );
  if (!title)
    return (
      <div className="public-form-wrap">
        <div className="public-form-card">
          {logo}
          <h1>{t('Форма недоступна')}</h1>
          <p>{error}</p>
        </div>
      </div>
    );
  return (
    <div className="public-form-wrap">
      <div className="public-form-card">
        {logo}
        {sent ? (
          <div className="public-form-success">
            <Done size="xl" />
            <h1>{t('Заявка отправлена')}</h1>
            <p>{t('Мы получили ваше сообщение.')}</p>
          </div>
        ) : (
          <>
            <h1>{title}</h1>
            <p>{t('Оставьте контакты и коротко опишите запрос.')}</p>
            <form onSubmit={submit}>
              <label>
                {t('Тема обращения')}
                <input
                  className="field"
                  value={form.title}
                  onChange={e => setForm(f => ({ ...f, title: e.target.value }))}
                  maxLength={255}
                  placeholder={t('Чем мы можем помочь?')}
                />
              </label>
              <label>
                {t('Ваше имя')}
                <input
                  className="field"
                  value={form.contact_name}
                  onChange={e => setForm(f => ({ ...f, contact_name: e.target.value }))}
                  maxLength={255}
                />
              </label>
              <label>
                {t('Компания')}
                <input
                  className="field"
                  value={form.company_name}
                  onChange={e => setForm(f => ({ ...f, company_name: e.target.value }))}
                  maxLength={255}
                />
              </label>
              <div className="public-form-pair">
                <label>
                  {t('Телефон')}
                  <input
                    className="field"
                    type="tel"
                    value={form.phone}
                    onChange={e => setForm(f => ({ ...f, phone: e.target.value }))}
                    maxLength={80}
                  />
                </label>
                <label>
                  Email
                  <input
                    className="field"
                    type="email"
                    value={form.email}
                    onChange={e => setForm(f => ({ ...f, email: e.target.value }))}
                    maxLength={254}
                  />
                </label>
              </div>
              <label>
                {t('Сайт')}
                <input
                  className="field"
                  value={form.website}
                  onChange={e => setForm(f => ({ ...f, website: e.target.value }))}
                  maxLength={255}
                />
              </label>
              <label>
                {t('Сообщение')}
                <textarea
                  className="field"
                  value={form.message}
                  onChange={e => setForm(f => ({ ...f, message: e.target.value }))}
                  maxLength={10000}
                />
              </label>
              <label className="public-honeypot" aria-hidden="true">
                {t('Не заполняйте')}
                <input
                  className="field"
                  tabIndex={-1}
                  autoComplete="off"
                  value={form.website_hidden}
                  onChange={e => setForm(f => ({ ...f, website_hidden: e.target.value }))}
                />
              </label>
              {error && (
                <div className="public-form-error" role="alert">
                  {error}
                </div>
              )}
              <button className="btn btn-primary" disabled={busy} type="submit">
                <Send size="sm" /> {busy ? t('ОТПРАВЛЯЕМ…') : t('ОТПРАВИТЬ ЗАЯВКУ')}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
