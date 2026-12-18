# Codex CLI

1. Добавьте блок из [примера `config.toml`](config.toml) в `~/.codex/config.toml` или в `.codex/config.toml` доверенного
   проекта. Если секция `[mcp_servers.today-crm]` уже есть, обновите её. Подставьте адрес CRM с `/api/mcp`.
2. Загрузите личный ключ MCP в `TODAY_CRM_TOKEN` перед запуском Codex. Подойдёт менеджер секретов или ввод без показа
   по [примеру для Bash и Zsh](../claude-code/README.md).
3. Выполните `codex mcp list`. В сессии Codex откройте `/mcp` и попросите вывести воронки через `list_pipelines`.

Если нужна настройка для всех проектов, запишите тот же адрес командой:

```bash
codex mcp add today-crm --url https://crm.example.test/api/mcp --bearer-token-env-var TODAY_CRM_TOKEN
```

Команда меняет пользовательский `config.toml`. При необходимости добавьте `tool_timeout_sec = 150` к записи, чтобы дать
серверу время на запросы с несколькими страницами. [Документация Codex по MCP](https://developers.openai.com/codex/mcp).
