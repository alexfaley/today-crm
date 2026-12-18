# Подключить ИИ-агента к today CRM

1. В CRM откройте «Настройки → Ключи API и MCP» и нажмите «Получить строку». Сохраните адрес и личный ключ MCP. Для
   удалённой CRM используйте HTTPS.
2. Выберите клиент и добавьте сервер `today-crm` по инструкции ниже.
3. Попросите агента перечислить доступные воронки через `list_pipelines`. CRM выдаёт каждому ключу набор инструментов
   по текущим правам его владельца.

| Клиент            | Набор                                                                | Проверка                                                                                           |
| ----------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Claude Code       | [Команда и `.mcp.json`](claude-code/README.md)                       | Живая CRM: `claude mcp list` показал `Connected` для обоих вариантов в 2.1.325                     |
| Claude Desktop    | [Коннектор и `claude_desktop_config.json`](claude-desktop/README.md) | По документации, приложение не запускали                                                           |
| Codex CLI         | [Настройки TOML](codex-cli/README.md)                                | Синтаксис принят `codex mcp get` в 0.174.0 с временными параметрами `-c`, флаги сверены с `--help` |
| Cursor            | [Настройки `mcp.json`](cursor/README.md)                             | По документации, приложение не запускали                                                           |
| Другой MCP-клиент | [Streamable HTTP или stdio](generic/README.md)                       | Временная CRM: `initialize` и `tools/list` через Node-переходник                                   |

Если клиент запускает MCP как локальную команду, используйте [переходник stdio](stdio-adapter/README.md).

Храните ключ в менеджере секретов или окружении клиента. Если ключ попал в чат или репозиторий, отзовите его в CRM и
выпустите новый. Настроить HTTPS и общий пароль прокси поможет [памятка администратора](../../docs/admin/mcp.md).

## Навык для Claude Code и Codex

Скопируйте папку [`skill`](skill/SKILL.md) целиком под именем `today-crm` в `.claude/skills/today-crm` для Claude Code
или в `.agents/skills/today-crm` для Codex, относительно корня рабочего проекта. Сохраните папку `references/` рядом с
`SKILL.md`. В новой сессии вызовите навык командой `/today-crm` в Claude Code или `$today-crm` в Codex. Подключение MCP
настраивается отдельно. [Навыки Claude Code](https://code.claude.com/docs/en/skills) · [Навыки Codex](https://developers.openai.com/codex/skills).
