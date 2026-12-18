# Claude Code

Перед запуском Claude Code задайте `TODAY_CRM_URL` (адрес CRM без пути и завершающей `/`) и загрузите личный ключ MCP в
`TODAY_CRM_TOKEN` через менеджер секретов или ввод без отображения. Например, в Bash или Zsh:

```bash
export TODAY_CRM_URL=https://crm.example.test
printf 'Личный ключ MCP: '
stty -echo
read -r TODAY_CRM_TOKEN
stty echo
printf '\n'
export TODAY_CRM_TOKEN
```

В корне рабочего проекта создайте сервер одной командой:

```bash
claude mcp add --transport http --scope project today-crm "$TODAY_CRM_URL/api/mcp" \
  --header 'Authorization: Bearer ${TODAY_CRM_TOKEN}'
```

Либо скопируйте [пример `.mcp.json`](.mcp.json) в корень проекта. Если файл уже есть, добавьте только объект
`mcpServers.today-crm`. Одинарные кавычки вокруг заголовка в команде сохраняют ссылку на переменную. Значение ключа
подставит Claude Code при загрузке конфигурации.

Откройте Claude Code из того же окружения. В `/mcp` разрешите сервер проекта и проверьте его статус. Затем попросите
вывести воронки через `list_pipelines`. Команда `claude mcp list` показывает серверы проекта и статус подключения.

[Документация Claude Code по MCP](https://code.claude.com/docs/en/mcp).
