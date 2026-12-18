// Единственный пул потока копирования в процессе CRM (server/copy-pool.js). После копирования тысячи новых сделок
// помечены «пересчитать» для поиска: отметки разбираются кусками, как после загрузки таблиц
import { db } from './core.js';
import { createCopyPool } from './copy-pool.js';
import { drainSearchMarks } from './import-runtime.js';

export const copyPool = createCopyPool({ db });
copyPool.onIdle(() => drainSearchMarks());
