import { defineConfig } from 'vite';

// today CRM: окно «Отчётов» для промо-сайта (embed-reports.html → /embed/reports, только демо: server/embed.js).
// Отдельная сборка после главной (npm run build): общая сборка двух страниц делит модули на общие файлы, и главный
// файл CRM вырос бы за бюджет tests/bundle-size.test.js. Файлы окна — в dist/assets/embed/ (Caddy кэширует /assets/*
// на год), страница — dist/embed-reports.html; public/ уже скопировала главная сборка
export default defineConfig({
  base: process.env.TODAY_CRM_BASE_PATH || process.env.OPENCRM_BASE_PATH || '/',
  esbuild: { jsx: 'automatic' },
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    assetsDir: 'assets/embed',
    rollupOptions: { input: { embed: 'embed-reports.html' } },
  },
});
