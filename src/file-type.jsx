// today CRM: значок формата файла — по расширению имени, без него по типу MIME.
// Рисунки — src/icons.jsx (Phosphor light, MIT).
import {
  ICON_SIZES,
  FileCsv,
  FileDoc,
  FileImage,
  FileJpg,
  FileOther,
  FilePdf,
  FilePng,
  FilePpt,
  FileTxt,
  FileXls,
  FileZip,
} from './icons.jsx';

const BY_EXT = [
  [/^(xlsx?|xlsm|xlsb|ods|numbers)$/, FileXls],
  [/^(docx?|odt|rtf|pages)$/, FileDoc],
  [/^pdf$/, FilePdf],
  [/^png$/, FilePng],
  [/^jpe?g$/, FileJpg],
  [/^(gif|webp|heic|heif|bmp|tiff?|svg|avif)$/, FileImage],
  [/^(csv|tsv)$/, FileCsv],
  [/^(pptx?|odp|key)$/, FilePpt],
  [/^(zip|rar|7z|gz|tgz|tar|bz2|xz)$/, FileZip],
  [/^(txt|md|log)$/, FileTxt],
];
const BY_MIME = [
  [/spreadsheet|excel/, FileXls],
  [/wordprocessing|msword/, FileDoc],
  [/pdf/, FilePdf],
  [/^image\/png/, FilePng],
  [/^image\/jpe?g/, FileJpg],
  [/^image\//, FileImage],
  [/csv/, FileCsv],
  [/presentation|powerpoint/, FilePpt],
  [/zip|compressed|x-7z|x-rar|gzip|x-tar/, FileZip],
  [/^text\//, FileTxt],
];

export function fileTypeIcon({ filename = '', mime_type = '' } = {}) {
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (ext) for (const [re, Icon] of BY_EXT) if (re.test(ext)) return Icon;
  const mime = String(mime_type).toLowerCase();
  for (const [re, Icon] of BY_MIME) if (re.test(mime)) return Icon;
  return FileOther;
}

// размер — только из шкалы xs | sm | md | lg | xl, как у всех значков
export default function FileTypeIcon({ file, size = 'md' }) {
  const Glyph = fileTypeIcon(file);
  return <Glyph size={ICON_SIZES.includes(size) ? size : 'md'} />;
}
