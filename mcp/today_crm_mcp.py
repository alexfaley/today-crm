#!/usr/bin/env python3
"""Переходник MCP: stdio -> /api/mcp today CRM. Своего списка инструментов нет, всё решает сервер.

Каждая строка stdin (сообщение JSON-RPC) уходит одним POST на {TODAY_CRM_URL}/api/mcp, ответ сервера идёт в stdout как есть.
Права, видимость и тексты ошибок инструментов определяет CRM по личному ключу MCP (Настройки -> Ключи).
Python 3, без сторонних пакетов.

Переменные окружения:
  TODAY_CRM_URL    - адрес CRM, например https://crm.example.ru
  TODAY_CRM_TOKEN  - личный ключ MCP
Прежние имена OPENCRM_URL и OPENCRM_TOKEN тоже читаются (новые имеют приоритет).
"""
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request

VERSION = "0.6.0"
BASE = (os.environ.get("TODAY_CRM_URL") or os.environ.get("OPENCRM_URL") or "").rstrip("/")
TOKEN = os.environ.get("TODAY_CRM_TOKEN") or os.environ.get("OPENCRM_TOKEN") or ""
REVISION_KEY = "io.modelcontextprotocol/protocolVersion"
MAX_RETRIES = 5
MAX_WAIT = 30
state = {"version": None}


def header_value(text):
    """Значение заголовка: не-ASCII и пробелы по краям уходят как =?base64?...?=."""
    if text.isascii() and text == text.strip():
        return text
    return "=?base64?" + base64.b64encode(text.encode("utf-8")).decode("ascii") + "?="


def protocol_headers(message):
    params = message.get("params")
    meta = params.get("_meta") if isinstance(params, dict) else None
    revision = meta.get(REVISION_KEY) if isinstance(meta, dict) else None
    if isinstance(revision, str) and revision:
        headers = {"MCP-Protocol-Version": revision, "Mcp-Method": header_value(str(message.get("method", "")))}
        if message.get("method") == "tools/call" and isinstance(params.get("name"), str):
            headers["Mcp-Name"] = header_value(params["name"])
        return headers
    return {"MCP-Protocol-Version": state["version"]} if state["version"] else {}


def post(message):
    """Один POST; возвращает (статус, заголовок Retry-After, тело байтами). Сетевая ошибка - исключение."""
    headers = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json",
               "Accept": "application/json, text/event-stream", **protocol_headers(message)}
    req = urllib.request.Request(BASE + "/api/mcp", method="POST", headers=headers,
                                 data=json.dumps(message, ensure_ascii=False).encode("utf-8"))
    try:
        # сервер обрывает вызов инструмента на 120 с (DEADLINE_MS) и отвечает сам; 150 с - с запасом на ответ
        with urllib.request.urlopen(req, timeout=150) as r:
            return r.status, r.headers.get("Retry-After"), r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Retry-After"), e.read()


def failure(message, code, text):
    if "id" not in message or message["id"] is None:
        return None
    return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": code, "message": text}}


def forward(message):
    """Сообщение клиента -> ответ для stdout (dict) или None, если отвечать нечего."""
    if not BASE or not TOKEN:
        return failure(message, -32000, "нет TODAY_CRM_URL или TODAY_CRM_TOKEN: проверьте файл окружения")
    for attempt in range(MAX_RETRIES + 1):
        try:
            status, retry_after, raw = post(message)
        except (OSError, ValueError) as e:
            return failure(message, -32000, f"CRM недоступна: {e}")
        wait = int(retry_after) if retry_after and retry_after.isdigit() else None
        if status in (429, 503) and wait is not None and wait <= MAX_WAIT and attempt < MAX_RETRIES:
            time.sleep(wait)
            continue
        break
    if status == 202:
        return None
    try:
        body = json.loads(raw.decode("utf-8")) if raw else None
    except ValueError:
        body = None
    if isinstance(body, dict) and body.get("jsonrpc") == "2.0":
        result = body.get("result")
        if message.get("method") == "initialize" and isinstance(result, dict) and result.get("protocolVersion"):
            state["version"] = result["protocolVersion"]
        return body
    text = body.get("error") if isinstance(body, dict) else None
    return failure(message, status, text if isinstance(text, str) and text else f"CRM ответила {status}")


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(message, dict):
            continue
        reply = forward(message)
        if reply is not None:
            sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
