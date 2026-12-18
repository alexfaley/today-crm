// Настольная обёртка today CRM.
/* global process */
import { app, dialog, Menu, nativeImage, powerSaveBlocker, shell, Tray } from 'electron';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createWindows } from './windows.js';
import { freePort, startProcess, waitForServer } from './server-process.js';

const profile = process.env.TODAY_CRM_DESKTOP_USER_DATA;
if (profile) {
  if (!isAbsolute(profile)) throw new Error('Для профиля приложения нужен абсолютный путь');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath('userData', profile);
}

if (app.requestSingleInstanceLock()) run();
else app.quit();

function run() {
  const dataDir = app.getPath('userData');
  const settingsPath = join(dataDir, 'desktop.json');
  const runtime = app.isPackaged ? join(process.resourcesPath, 'runtime') : join(import.meta.dirname, 'out', 'runtime');
  const windows = createWindows(() => quitting);
  let settings = { officeAccess: false };
  let tray;
  let server;
  let ready = false;
  let quitting = false;
  let canQuit = false;
  let transition;
  let backup;
  let blocker;

  function updatePowerBlocker() {
    if (ready && settings.officeAccess && !quitting) {
      blocker ??= powerSaveBlocker.start('prevent-app-suspension');
    } else if (blocker !== undefined) {
      powerSaveBlocker.stop(blocker);
      blocker = undefined;
    }
  }

  function tellError(message, detail) {
    if (!quitting) void dialog.showMessageBox({ type: 'error', title: 'today CRM Desktop', message, detail });
  }

  function showServerError(error) {
    if (quitting) return;
    let hint = 'Проверьте папку данных и перезапустите сервер через меню приложения.';
    if (error.code === 'EADDRINUSE')
      hint = 'Порт занят. Перезапустите сервер через меню, чтобы выбрать свободный порт.';
    else if (error.code?.startsWith('SQLITE_'))
      hint = 'Проверьте доступ к файлу базы today-crm.db и перезапустите сервер через меню приложения.';
    windows.open();
    void windows.status('Сервер CRM недоступен', hint, error.message);
  }

  async function restart(officeAccess) {
    ready = false;
    windows.closeOffice();
    void windows.status('Запуск today CRM', 'Сервер готовит базу данных. Дождитесь открытия CRM.');
    try {
      await server?.stop();
      if (quitting) return;
      const host = officeAccess ? '0.0.0.0' : '127.0.0.1';
      const port = await freePort(host, settings.port);
      if (quitting) return;
      const next = startProcess(runtime, dataDir, { host, port });
      server = next;
      await waitForServer(next);
      if (quitting) return;
      if (officeAccess !== settings.officeAccess || port !== settings.port) {
        const updated = { officeAccess, port };
        writeFileSync(`${settingsPath}.tmp`, JSON.stringify(updated), { mode: 0o600 });
        renameSync(`${settingsPath}.tmp`, settingsPath);
        settings = updated;
      }
      ready = true;
      next.exited.then(code => {
        if (server !== next || !ready || quitting) return;
        ready = false;
        windows.closeOffice();
        updatePowerBlocker();
        updateTray();
        showServerError(new Error(`Процесс сервера завершился с кодом ${code}`));
      });
      void windows.crm(`http://127.0.0.1:${port}`);
    } catch (error) {
      await server?.stop();
      showServerError(error);
    }
  }

  function start(officeAccess = settings.officeAccess) {
    if (transition || backup || quitting) return;
    transition = restart(officeAccess).finally(() => {
      transition = undefined;
      updatePowerBlocker();
      updateTray();
    });
    updateTray();
  }

  function makeBackup() {
    if (backup || !ready || transition || quitting) return;
    backup = (async () => {
      const task = startProcess(runtime, dataDir, { backup: join(dataDir, 'backups') });
      try {
        const folder = await task.result;
        if (!quitting) void dialog.showMessageBox({ message: 'Резервная копия готова', detail: folder });
      } finally {
        await task.stop();
      }
    })()
      .catch(error => tellError('Не удалось сделать резервную копию', error.message))
      .finally(() => {
        backup = undefined;
        updateTray();
      });
    updateTray();
  }

  // Сборка для показа несёт демо-базу (prepare.js --demo). Её получает только профиль без своей базы.
  // Вложения копируются раньше базы: прерванное копирование повторится при следующем запуске.
  function seedDemo() {
    const source = join(runtime, 'demo');
    const database = join(dataDir, 'today-crm.db');
    if (!existsSync(join(source, 'today-crm.db')) || existsSync(database)) return;
    if (existsSync(join(source, 'uploads')))
      cpSync(join(source, 'uploads'), join(dataDir, 'uploads'), { recursive: true });
    copyFileSync(join(source, 'today-crm.db'), `${database}.tmp`);
    renameSync(`${database}.tmp`, database);
  }

  function updateTray() {
    const commands = [
      { label: 'Открыть today CRM', click: windows.open },
      { type: 'separator' },
      {
        label: 'Доступ из сети офиса',
        type: 'checkbox',
        checked: settings.officeAccess,
        enabled: !transition && !backup,
        click: () => start(!settings.officeAccess),
      },
      {
        label: 'Показать адрес и QR-код',
        enabled: ready && settings.officeAccess && !transition,
        click: () => {
          void windows.showOffice(settings.port).catch(error => tellError('Не удалось показать адрес', error.message));
        },
      },
      { type: 'separator' },
      {
        label: 'Открыть папку данных',
        click: () => {
          void shell.openPath(dataDir).then(error => {
            if (error) tellError('Не удалось открыть папку данных', error);
          });
        },
      },
      { label: 'Сделать копию сейчас', enabled: ready && !backup && !transition, click: makeBackup },
      { label: 'Перезапустить сервер', enabled: !transition && !backup, click: () => start() },
      { type: 'separator' },
      { label: 'Выйти', accelerator: 'CommandOrControl+Q', click: () => app.quit() },
    ];
    tray.setContextMenu(Menu.buildFromTemplate(commands));
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { label: 'today CRM Desktop', submenu: commands },
        {
          label: 'Правка',
          submenu: [
            { role: 'undo', label: 'Отменить' },
            { role: 'redo', label: 'Повторить' },
            { type: 'separator' },
            { role: 'cut', label: 'Вырезать' },
            { role: 'copy', label: 'Копировать' },
            { role: 'paste', label: 'Вставить' },
            { role: 'selectAll', label: 'Выбрать всё' },
          ],
        },
      ]),
    );
  }

  app.on('second-instance', () => {
    if (!quitting) windows.open();
  });
  app.on('activate', () => {
    if (!quitting) windows.open();
  });
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => {
    if (canQuit) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    updatePowerBlocker();
    void Promise.allSettled([transition, server?.stop(), backup]).then(() => {
      canQuit = true;
      app.quit();
    });
  });

  void app.whenReady().then(() => {
    if (quitting) return;
    const image = nativeImage.createFromPath(join(import.meta.dirname, 'tray.png'));
    if (process.platform === 'darwin') image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setToolTip('today CRM Desktop');
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
      settings = { officeAccess: saved.officeAccess === true, port: saved.port };
    } catch (error) {
      if (error.code !== 'ENOENT')
        tellError('Не удалось прочитать настройки приложения', 'При запуске доступ из сети офиса выключен.');
    }
    try {
      seedDemo();
    } catch (error) {
      tellError('Не удалось загрузить демо-данные', `CRM откроется с пустой базой. ${error.message}`);
    }
    windows.open();
    start();
  });
}
