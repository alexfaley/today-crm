# Другой MCP-клиент

Для Streamable HTTP укажите адрес `https://crm.example.test/api/mcp` и заголовок
`Authorization: Bearer <личный ключ MCP>`. Если клиент предлагает поле «Bearer token», вставьте в него только ключ.
CRM принимает отдельный JSON-RPC `POST` на сообщение, возвращает JSON и не открывает SSE-поток. `GET` и `DELETE`
получают `405`.

Если клиент поддерживает только запуск команды (stdio), укажите абсолютный путь к Node.js 22+ как команду и абсолютный
путь к [переходнику `today-crm.mjs`](../stdio-adapter/today-crm.mjs) как единственный аргумент. Передайте процессу
`TODAY_CRM_URL` с адресом CRM без `/api/mcp` и `TODAY_CRM_TOKEN` с личным ключом.

После подключения проверьте, что клиент выводит инструменты сервера и может выполнить `list_pipelines`. Для ручной
проверки `initialize` используйте [пример запроса](../../../docs/admin/mcp.md#проверка).
Транспорт и версии протокола описаны в [документации CRM](../../../docs/dev/mcp.md#как-устроен-запрос) и
[спецификации MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
