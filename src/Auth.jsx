// today CRM: экран входа и первой настройки (вынесен из main.jsx)
import { t } from './i18n.js';
import { useState } from 'react';
import todayLogo from './assets/today-favicon.svg';
import { api } from './api.js';

// ошибка входа видна прямо в форме: общий тост живёт в рабочем экране, на экране входа его нет
export default function Auth({ setup, onAuth }) {
  const [email, setEmail] = useState(''),
    [password, setPassword] = useState(''),
    [name, setName] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <div className="auth-bg">
      <div className="auth-card">
        <img className="auth-logo" src={todayLogo} alt="" />
        <h1>today CRM</h1>
        <p>{setup ? t('Создайте первый аккаунт администратора') : t('Войдите в рабочее пространство')}</p>
        <form
          onSubmit={async e => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              onAuth(
                await api(setup ? '/setup' : '/login', {
                  method: 'POST',
                  body: setup ? { name, email, password } : { email, password },
                }),
              );
            } catch (err) {
              setError(err.message || String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          {setup && (
            <label>
              {t('Имя')}
              <input
                className="field"
                required
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder={t('Ваше имя')}
              />
            </label>
          )}
          <label>
            Email
            <input
              className="field"
              required
              type="email"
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
              minLength={setup ? 10 : 1}
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder={setup ? t('Не менее 10 символов') : t('Пароль')}
            />
          </label>
          {error && (
            <p className="auth-error" role="alert">
              {error}
            </p>
          )}
          <button className="btn btn-primary wide" disabled={busy}>
            {setup ? t('СОЗДАТЬ АККАУНТ') : t('ВОЙТИ')}
          </button>
        </form>
        <small>{t('Данные хранятся на вашем сервере')}</small>
      </div>
    </div>
  );
}
