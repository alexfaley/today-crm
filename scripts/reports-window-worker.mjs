// today CRM: один язык окна отчётов (scripts/reports-window.mjs). Поток со своим process.env: своя база, свой порт,
// свой сервер CRM. Окно открывается «Моим днём» ровного менеджера; роль владельца — чтобы видеть все вкладки и всю
// команду. Изменить ничего нельзя: прослойка пропускает только чтение отчётов
import { createHash, randomBytes } from 'node:crypto';
import { parentPort } from 'node:worker_threads';

const { db } = await import('../server/index.js');
const steady = db.prepare("SELECT id FROM users WHERE email='marina@coffee.example'").get().id;
db.prepare("UPDATE users SET role_id=(SELECT id FROM roles WHERE kind='owner') WHERE id=?").run(steady);
const token = randomBytes(32).toString('hex');
db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)').run(
  createHash('sha256').update(token).digest('hex'),
  steady,
  Date.now() + 400 * 86400000,
);
parentPort.postMessage({ token });
