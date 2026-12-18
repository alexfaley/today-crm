// today CRM: страница приглашения /invite/<токен> — открывается без входа. Гость видит только
// название CRM, вводит имя, почту и пароль и сразу входит (POST /api/invite/:token отвечает как вход). Недействительная
// ссылка (нет такой, принята, истекла, отозвана) — одна и та же надпись. Оформление — как у экрана входа
// (src/Auth.jsx, классы auth-*): отдельный файл, в главный не входит (src/screens.jsx).
import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import todayLogo from './assets/today-favicon.svg';
import { api } from './api.js';

// ответ сервера «приглашение не действует» (переведённый на язык интерфейса) — страница недействительной ссылки
const dead = message => message === t('Приглашение не действует');

export default function InvitePage({ token, onAuth }) {
  const [account, setAccount] = useState(''),
    [state, setState] = useState('loading'),
    [problem, setProblem] = useState(''),
    [name, setName] = useState(''),
    [email, setEmail] = useState(''),
    [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api('/invite/' + encodeURIComponent(token))
      .then(data => {
        if (!live) return;
        setAccount(data.account);
        setState('open');
      })
      .catch(err => {
        if (!live) return;
        setProblem(dead(err.message) ? '' : err.message || String(err));
        setState('dead');
      });
    return () => {
      live = false;
    };
  }, [token]);
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const user = await api('/invite/' + encodeURIComponent(token), {
        method: 'POST',
        body: { name, email, password },
      });
      onAuth(user);
    } catch (err) {
      if (dead(err.message)) {
        setProblem('');
        setState('dead');
      } else setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="auth-bg">
      <div className="auth-card">
        <img className="auth-logo" src={todayLogo} alt="" />
        {state === 'loading' && <p>{t('Загружаем…')}</p>}
        {state === 'dead' && (
          <>
            <h1>today CRM</h1>
            <p role="alert">
              {problem || t('Приглашение не действует. Попросите новую ссылку у того, кто вас пригласил.')}
            </p>
          </>
        )}
        {state === 'open' && (
          <>
            <h1>{t('Вас пригласили в {0}', { 0: account })}</h1>
            <p>{t('Придумайте пароль: по нему вы будете входить дальше.')}</p>
            <form onSubmit={submit}>
              <label>
                {t('Имя')}
                <input
                  className="field"
                  required
                  maxLength={120}
                  autoComplete="name"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={t('Ваше имя')}
                />
              </label>
              <label>
                Email
                <input
                  className="field"
                  required
                  type="email"
                  maxLength={254}
                  autoComplete="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  placeholder="name@company.ru"
                />
              </label>
              <label>
                {t('Пароль')}
                <input
                  className="field"
                  required
                  type="password"
                  minLength={10}
                  autoComplete="new-password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder={t('Не менее 10 символов')}
                />
              </label>
              {error && (
                <p className="auth-error" role="alert">
                  {error}
                </p>
              )}
              <button className="btn btn-primary wide" disabled={busy}>
                {t('Войти')}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
