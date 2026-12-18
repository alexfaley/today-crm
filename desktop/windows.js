// Настольная обёртка today CRM.
import { BrowserWindow, shell } from 'electron';
import { networkInterfaces } from 'node:os';
import { URL } from 'node:url';
import QRCode from 'qrcode';

const escape = text =>
  String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function document(title, body) {
  const html = `<!doctype html>
    <html lang="ru"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <title>${escape(title)}</title>
    <style>
      :root { color-scheme: light dark; font: 16px system-ui, sans-serif; }
      body { margin: 32px; }
      h1 { font-size: 24px; }
      p, pre { line-height: 1.5; overflow-wrap: anywhere; }
      pre { white-space: pre-wrap; }
      figure { margin: 24px 0; }
      img { display: block; width: 208px; height: 208px; margin-top: 8px; }
    </style></head><body><h1>${escape(title)}</h1>${body}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function createWindows(isQuitting) {
  let main;
  let office;
  let crmOrigin;

  function open() {
    if (!main) {
      main = new BrowserWindow({
        title: 'today CRM Desktop',
        width: 1320,
        height: 900,
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      main.on('close', event => {
        if (isQuitting()) return;
        event.preventDefault();
        main.hide();
      });
      main.on('closed', () => (main = undefined));
      const navigate = (event, url) => {
        if (new URL(url).origin !== crmOrigin) event.preventDefault();
      };
      main.webContents.on('will-navigate', navigate);
      main.webContents.on('will-redirect', navigate);
      main.webContents.setWindowOpenHandler(({ url }) => {
        const target = new URL(url);
        if (target.origin === crmOrigin) return { action: 'allow' };
        if (['http:', 'https:'].includes(target.protocol)) void shell.openExternal(target.href).catch(() => {});
        return { action: 'deny' };
      });
    }
    main.show();
    main.focus();
    return main;
  }

  function status(title, hint, detail = '') {
    crmOrigin = undefined;
    const body = `<p>${escape(hint)}</p>${detail ? `<pre>${escape(detail)}</pre>` : ''}`;
    return (main ?? open()).loadURL(document(title, body)).catch(() => {});
  }

  return {
    open,
    status,
    async crm(origin) {
      crmOrigin = origin;
      try {
        await (main ?? open()).loadURL(origin);
      } catch (error) {
        if (crmOrigin === origin && !isQuitting())
          await status('Не удалось открыть CRM', 'Перезапустите сервер через меню приложения.', error.message);
      }
    },
    async showOffice(port) {
      office?.destroy();
      office = new BrowserWindow({
        title: 'Доступ из сети офиса',
        parent: main,
        width: 470,
        height: 510,
        show: false,
        autoHideMenuBar: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const panel = office;
      panel.on('closed', () => (office = undefined));
      const addresses = [
        ...new Set(
          Object.values(networkInterfaces())
            .flat()
            .filter(info => info && info.family === 'IPv4' && !info.internal)
            .map(info => `http://${info.address}:${port}`),
        ),
      ];
      const codes = await Promise.all(
        addresses.map(async address => {
          const qr = await QRCode.toDataURL(address, { width: 208 });
          return `<figure><figcaption>${escape(address)}</figcaption>
            <img src="${qr}" alt="QR-код для ${escape(address)}"></figure>`;
        }),
      );
      if (panel.isDestroyed()) return;
      const body = codes.length
        ? `<p>Откройте один из адресов в браузере или отсканируйте QR-код. Подключитесь к той же офисной сети.</p>
            <p>HTTP передаёт пароли и данные без шифрования.</p>${codes.join('')}`
        : '<p>Подключите этот компьютер к сети офиса по Wi-Fi или кабелю и снова откройте окно.</p>';
      try {
        await panel.loadURL(document('Доступ из сети офиса', body));
      } catch (error) {
        if (panel.isDestroyed()) return;
        throw error;
      }
      if (!panel.isDestroyed()) panel.show();
    },
    closeOffice() {
      office?.destroy();
    },
  };
}
