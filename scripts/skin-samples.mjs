// today CRM: архивы-образцы наших скинов в формате «Свой скин» (кнопка «скачать образец»
// в каталоге скинов на промо-сайте). Каждый архив — папка <скин>/ с skin.json и картинками; перед упаковкой скин
// проходит ту же проверку, что загрузка на сервере (server/skin-bundle.js). Архивы собирает системный zip.
// Запуск: node scripts/skin-samples.mjs <папка> [скин…]
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readSkinBundle, skinFiles } from '../server/skin-bundle.js';

export const OUR_SKINS = ['winxp', 'gta6', 'barbie', 'newyear'];
const root = new URL('..', import.meta.url).pathname;

// тело загрузки, как его шлёт браузер (src/skins/skin-upload.js, sendSkin): длина описи, опись, картинки подряд
const buildSkinBundle = (skin, files) => {
  const manifest = Buffer.from(
    JSON.stringify({ skin, files: [...files].map(([name, bytes]) => ({ name, size: bytes.length })) }),
  );
  const head = Buffer.alloc(4);
  head.writeUInt32BE(manifest.length);
  return Buffer.concat([head, manifest, ...files.values()]);
};

// скин и его картинки с диска; проверка — как у сервера, ошибка падает с текстом сервера
export function readOurSkin(id) {
  const raw = JSON.parse(readFileSync(join(root, 'src/skins', `${id}.json`), 'utf8'));
  const files = new Map();
  for (const name of skinFiles(raw)) files.set(name, readFileSync(join(root, 'public/skins', id, name)));
  readSkinBundle(buildSkinBundle(raw, files));
  return { raw, files };
}

function pack(id, outDir) {
  const { raw, files } = readOurSkin(id);
  const stage = mkdtempSync(join(tmpdir(), 'skin-sample-'));
  try {
    mkdirSync(join(stage, id));
    writeFileSync(join(stage, id, 'skin.json'), JSON.stringify(raw, null, 2) + '\n');
    for (const name of files.keys()) cpSync(join(root, 'public/skins', id, name), join(stage, id, name));
    const zip = join(outDir, `today-crm-skin-${id}.zip`);
    rmSync(zip, { force: true });
    // -X — без служебных полей macOS, -D — без отдельных записей папок
    execFileSync('zip', ['-r', '-X', '-D', '-q', zip, id], { cwd: stage });
    return zip;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const [out, ...ids] = process.argv.slice(2);
  if (!out) {
    console.error('Запуск: node scripts/skin-samples.mjs <папка> [скин…]');
    process.exit(2);
  }
  mkdirSync(out, { recursive: true });
  for (const id of ids.length ? ids : OUR_SKINS) console.log(pack(id, resolve(out)));
}
