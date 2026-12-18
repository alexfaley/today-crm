// Тестовый администратор автотестов интерфейса: только для временной базы scripts/e2e-server.mjs
export const E2E_USER = { email: 'e2e@example.test', password: 'e2e-only-password' };
// свой администратор для тестов тем и скинов: тема и скин хранятся у пользователя, и скин общего
// администратора (падающие купюры GTA-6) нагружал Safari в соседних тестах, они падали случайно
export const E2E_THEME_USER = { email: 'e2e-theme@example.test', password: 'e2e-theme-only-password' };
