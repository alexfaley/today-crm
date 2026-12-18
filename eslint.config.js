import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  {
    ignores: [
      'dist',
      'data',
      'node_modules',
      'vendor',
      'test-results',
      'playwright-report',
      '.explore.mjs',
      '.steps.js',
      // сборки настольного приложения
      'desktop/out',
      'desktop/release',
    ],
  },
  js.configs.recommended,
  {
    rules: {
      // пустой catch — осознанное «по возможности»: localStorage, разбор JSON с запасным значением, буфер обмена
      'no-empty': ['error', { allowEmptyCatch: true }],
      // _next — четвёртый аргумент обработчика ошибок Express; { лишнее, ...остальное } — способ убрать поле
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
  {
    files: ['src/**/*.{js,jsx}'],
    languageOptions: { globals: globals.browser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { 'react-hooks': reactHooks },
    rules: { 'react-hooks/rules-of-hooks': 'error', 'react-hooks/exhaustive-deps': 'error' },
  },
  {
    files: [
      'server/**/*.js',
      'scripts/**/*.mjs',
      'deploy/**/*.mjs',
      'connectors/**/*.mjs',
      'tools/**/*.js',
      'tests/**/*.js',
      '*.config.js',
    ],
    languageOptions: { globals: globals.node },
  },
  // e2e: код теста в Node, колбэки page.evaluate — в браузере
  { files: ['e2e/**/*.js'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
];
