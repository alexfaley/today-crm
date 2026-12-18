// today CRM: где сервер автотестов держит свою базу — одно место для scripts/e2e-server.mjs и уборки e2e
// (e2e/comms-bridge.js deleteLink). Раньше путь был записан в двух местах, и смена одного молча ломала уборку
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const e2eFolder = port => join(process.env.E2E_DIR || tmpdir(), `today-crm-e2e-${port}`);
export const e2eDbPath = port => join(e2eFolder(port), 'e2e.db');
