const rawBase = import.meta.env?.BASE_URL || '/';
// без хвостового «/»: путь приложения склеивается как base + «/…»
export const appBase = rawBase.replace(/\/$/, '');

export function appPath(path) {
  return appBase + path;
}
