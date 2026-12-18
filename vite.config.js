import { defineConfig } from 'vite';

// главный файл приложения грузится из src/boot.js после словаря (src/i18n.js); браузеру сразу говорим его качать —
// иначе запрос ушёл бы только после стартового файла
const preloadMain = () => {
  let base = '/';
  return {
    name: 'today-preload-main',
    apply: 'build',
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml(html, ctx) {
      const main = Object.values(ctx.bundle || {}).find(
        chunk =>
          chunk.type === 'chunk' && chunk.isDynamicEntry && chunk.moduleIds.some(id => id.endsWith('/src/main.jsx')),
      );
      if (!main) throw new Error('vite.config.js: не найден главный файл приложения (src/main.jsx)');
      // стили приложения — тоже сразу, как было, когда они подключались из точки входа
      const css = [...(main.viteMetadata?.importedCss || [])].map(file => ({
        tag: 'link',
        attrs: { rel: 'stylesheet', crossorigin: true, href: base + file },
        injectTo: 'head',
      }));
      return [
        {
          tag: 'link',
          attrs: { rel: 'modulepreload', crossorigin: true, href: base + main.fileName },
          injectTo: 'head',
        },
        ...css,
      ];
    },
  };
};
export default defineConfig({
  base: process.env.TODAY_CRM_BASE_PATH || process.env.OPENCRM_BASE_PATH || '/',
  // JSX без import React в каждом файле
  esbuild: { jsx: 'automatic' },
  plugins: [preloadMain()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': process.env.TODAY_CRM_DEV_API_TARGET || process.env.OPENCRM_DEV_API_TARGET || 'http://127.0.0.1:3001',
    },
  },
});
