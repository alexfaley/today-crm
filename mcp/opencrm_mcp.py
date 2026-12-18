#!/usr/bin/env python3
"""Прежний путь переходника MCP: запускает today_crm_mcp.py из этой же папки.

Файл оставлен, чтобы настройки, где указан mcp/opencrm_mcp.py, работали без правок. Работает и под python3 -I:
соседний файл берётся по абсолютному пути от __file__, а не через sys.path.
"""
import os
import runpy

runpy.run_path(os.path.join(os.path.dirname(os.path.abspath(__file__)), "today_crm_mcp.py"), run_name="__main__")
