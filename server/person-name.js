// today CRM: имя и фамилия контакта. В базе — first_name и last_name; name — «Имя Фамилия» для
// списков, поиска и API. Строку целиком («Енютина Анна», «Наталья Яфизова») раскладывает словарь имён: слово из словаря —
// имя (с отчеством следом, если оно есть), остальное — фамилия; порядок слов не важен. Не узнали имя, в строке компания,
// ник, цифры или больше трёх слов — всё остаётся в «Имени», как было до разделения (sure: false — «спорная»).

const RU = `
авдей авдотья аврора агата агафья агнесса агния ада аделина аделя адриан аза азат азалия алан алевтина александр
александра алексей алена алена алеся али алик алина алиса алия алла альберт альбина альфия амир амина анастасия
анатолий ангелина андрей анжела анжелика анна антон антонина анфиса арина аркадий арсен арсений артем артемий артур
архип асель астрид ася афанасий богдан богдана борис бронислава вадим валентин валентина валерий валерия варвара
василий василиса вениамин вера вероника викентий виктор виктория вилен виолетта виталий виталина влад владимир
владислав владислава владлен всеволод вячеслав гавриил галина геннадий георгий герман глафира глеб гордей григорий
гульнара гульшат давид дамир дана данияр даниил данил дарина дарья демид демьян денис диана дина динара дмитрий
добрыня дорофей ева евгений евгения евдокия егор екатерина елена елизавета елисей емельян ераст ермолай есения ефим
жанна захар зарема петр светлана регина рената луиза камила камилла сабина эмма эльза ильмира гельмира севиль асият лусине асланбек юлина зинаида злата зоя иван игнат игорь илья ильдар ильнур инга инна иннокентий ирина ираида карина
кира кирилл клавдия клим константин корней кристина ксения кузьма лада лариса лев леонид леонтий лиана лидия лика
лилиана лилия лина любовь людмила майя макар максим марат маргарита марианна марина мария марк марта мартин матвей мелания
милана милена мирон мирослав мирослава митрофан михаил мурат надежда назар наиль нариман наталия наталья нелли ника
никита никифор николай нина нинель нонна олег оксана олеся ольга оскар павел платон полина прохор радик раиса рамиль
ринат рамзан ренат ринат роберт родион роза роман ростислав руслан рустам савва савелий самуил святослав севастьян
семен серафима сергей снежана софия софья станислав стелла степан стефания таисия тамара тарас татьяна тимофей тимур
тихон ульяна федор фаина филипп фридрих харитон эвелина эдгар эдуард элеонора элина эльвира эльдар эльмира эмилия
эмиль эрик юлиан юлиана юлия юрий ян яна ярослав ярослава
саша маша миша даша паша наташа таня катя галя валя света лена оля аня ира юля женя жора гоша гриша дима вова володя
костя коля толя толик вася ваня петя сережа серега леша алеша лёша боря витя слава стас влад рома тоша тема леня
ника лиза настя надя люда люба вера варя соня поля кира рита зоя тома тома марьяна фатима айгуль гузель лейла лейсан
`;
const EN = `
aaron adam adrian alan albert alex alexander alexandra alice alison amanda amy andrea andrew angela ann anna anne
anthony antonio arthur barbara ben benjamin bill bob brian carl carlos carol caroline catherine charles charlotte
chris christian christina christopher claire daniel david diana diane donald dorothy edward elena elizabeth emily emma
eric eva frank gary george grace hannah harry helen henry ian jack jacob james jane jason jeff jennifer jessica jim joe
john jonathan jose joseph julia julie karen kate kevin laura linda lisa louis lucy maria mark martin mary matthew
michael michelle mike natalie nicholas nick nicole olga oliver patricia paul peter philip rachel richard robert ryan
sam sarah scott sophia sophie stephen steven susan thomas tim tom victoria william
`;
const NAMES = new Set(
  `${RU} ${EN}`
    .split(/\s+/)
    .filter(Boolean)
    .map(w => w.replace(/ё/g, 'е')),
);
const norm = word =>
  String(word || '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');
export const isFirstName = word => NAMES.has(norm(word));
const isPatronymic = word => /(вич|вна|ична|инична|ьич)$/i.test(norm(word)) && norm(word).length > 5;
// не человек: компания, ник, ссылка, цифры, кавычки, тире-разделитель («Т-Мобайл — Енютина Анна»)
const NOT_PERSON = /[@\d«»"/\\|()[\]{}:;!?#]|\s[—–-]\s|(^|\s)(ооо|оао|зао|пао|ао|ип|llc|ltd|inc|gmbh)(\s|$)/iu;

export const joinName = (first, last) =>
  [first, last]
    .map(v => String(v ?? '').trim())
    .filter(Boolean)
    .join(' ');

// «Строка целиком» → { first, last, sure }
export function splitName(full) {
  const text = String(full ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  const words = text ? text.split(' ') : [];
  const unsure = { first: text, last: '', sure: false };
  if (!words.length) return { first: '', last: '', sure: true };
  if (NOT_PERSON.test(text) || words.length > 3) return unsure;
  if (words.length === 1) return { first: text, last: '', sure: isFirstName(text) };
  const at = words.map(isFirstName);
  const hits = at.filter(Boolean).length;
  if (hits !== 1) return unsure;
  const i = at.indexOf(true);
  const firstWords = [words[i]];
  if (words[i + 1] && isPatronymic(words[i + 1])) firstWords.push(words[i + 1]);
  const rest = words.filter((_, j) => j !== i && !(firstWords.length > 1 && j === i + 1));
  // «Дмитрий Прохоревич»: слово на -вич без фамилии рядом — это фамилия
  if (!rest.length && firstWords.length > 1) return { first: firstWords[0], last: firstWords[1], sure: true };
  // в остатке может быть только фамилия: одно слово, похожее на слово (буквы и дефис)
  if (rest.length !== 1 || !/^[\p{L}][\p{L}'’-]*$/u.test(rest[0])) return unsure;
  return { first: firstWords.join(' '), last: rest[0], sure: true };
}
