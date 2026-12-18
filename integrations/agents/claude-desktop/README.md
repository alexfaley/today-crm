# Claude Desktop

## Удалённый коннектор

Если в настройках Claude есть «Коннекторы → Добавить пользовательский коннектор» и способ входа «API key», укажите:

- URL — `https://crm.example.test/api/mcp`.
- Режим передачи — `Authorization: Bearer`. Вставьте только личный ключ MCP: Claude добавит `Bearer` сам.

Подключайте личный ключ к коннектору, доступному только вам. Для подключения из облака Claude адрес CRM должен быть
доступен сервису Claude по HTTPS. Если приложение не позволяет задать заголовок, CRM доступна только локально или
настройка создаёт общий коннектор для организации, используйте stdio. [Подключение удалённых коннекторов Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

## Локальный переходник stdio

1. Установите Node.js 22 или новее и сохраните [переходник `today-crm.mjs`](../stdio-adapter/today-crm.mjs).
2. В настройках Claude Desktop откройте раздел разработчика и нажмите «Edit Config». На macOS файл обычно лежит в
   `~/Library/Application Support/Claude/claude_desktop_config.json`, на Windows — в `%APPDATA%\Claude\claude_desktop_config.json`.
3. Добавьте `mcpServers.today-crm` из [примера JSON](claude_desktop_config.json). Подставьте абсолютные пути к `node` и
   `today-crm.mjs`, адрес CRM без `/api/mcp` и свой ключ. Путь к Node на macOS можно узнать через `command -v node`, на
   Windows — через `where.exe node`. В JSON на Windows используйте `/` или удваивайте `\`.
4. Полностью перезапустите Claude Desktop, включите `today-crm` в списке инструментов и попросите вывести воронки через
   `list_pipelines`.

В этом варианте ключ хранится в локальном файле настроек. Ограничьте доступ к файлу своей учётной записью. [Настройка локальных MCP-серверов в Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers).
