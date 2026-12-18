#!/usr/bin/env python3
"""Сквозная проверка MCP today CRM: временная база, свой сервер на свободном порту, MCP по stdio.

  python3 -I mcp/test_mcp_e2e.py [путь к форку today-crm]   (по умолчанию корень форка — папка выше mcp/)
"""
import http.cookiejar
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
FORK = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, ".."))


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main():
    port, tmp = free_port(), tempfile.mkdtemp(prefix="todaycrm-mcp-")
    env = dict(os.environ, PORT=str(port), HOST="127.0.0.1", NODE_ENV="development",
               DATABASE_PATH=os.path.join(tmp, "crm.db"), UPLOAD_DIR=os.path.join(tmp, "uploads"))
    server = subprocess.Popen(["node", "server/index.js"], cwd=FORK, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    base = f"http://127.0.0.1:{port}/api"
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

    def call(path, method="GET", body=None):
        req = urllib.request.Request(base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        with opener.open(req, timeout=10) as r:
            return json.loads(r.read() or b"null")

    try:
        for _ in range(50):
            try:
                call("/status"); break
            except Exception:
                time.sleep(0.1)
        call("/setup", "POST", {"name": "Тест", "email": "mcp-test@example.test", "password": secrets.token_hex(12)})
        pipeline = call("/pipelines")[0]
        stages = call(f"/stages?pipeline_id={pipeline['id']}")
        company = call("/companies", "POST", {"name": "Пример", "phone": "+7 000 000-00-02"})
        contact = call("/contacts", "POST", {"name": "Контакт", "company_id": company["id"], "email": "c@example.test"})
        deal = call("/deals", "POST", {"name": "Сделка для MCP", "stage_id": stages[0]["id"], "contact_id": contact["id"], "company_id": company["id"]})
        call(f"/deals/{deal['id']}", "PATCH", {"stage_id": stages[1]["id"]})
        call(f"/deals/{deal['id']}/notes", "POST", {"body": "Ждёт КП"})
        call(f"/deals/{deal['id']}", "PATCH", {"tags": "VIP", "price": 5000})
        call(f"/entity-notes/contact/{contact['id']}", "POST", {"body": "Любит звонки утром"})
        call(f"/deals/{deal['id']}/communications", "POST", {"kind": "call", "direction": "incoming", "body": "Клиент перезвонил"})
        call("/inbox", "POST", {"pipeline_id": pipeline["id"], "title": "Заявка с сайта", "contact_name": "Гость", "phone": "+7 911 000-11-22"})
        me = call("/me")
        task = call("/tasks", "POST", {"title": "Собрать КП", "deal_id": deal["id"], "owner_id": me["id"], "checklist": ["Цены", "Фото"]})
        first_item = call(f"/tasks/{task['id']}/checklist")["items"][0]
        call(f"/tasks/{task['id']}/checklist/{first_item['id']}", "PATCH", {"done": True})
        shared = call("/integrations/keys", "POST", {"name": "MCP", "scopes": ["crm:read"]})
        key = call("/me/keys", "POST", {"kind": "mcp", "name": "Владелец"})  # личный ключ MCP: общий в /api/mcp не пускают

        def open_mcp(token, script="today_crm_mcp.py", url_var="TODAY_CRM_URL", token_var="TODAY_CRM_TOKEN"):
            proc = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, script)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    text=True, env=dict(os.environ, **{url_var: f"http://127.0.0.1:{port}", token_var: token}))
            numbers = iter(range(1, 1000))

            def raw(method, params=None):
                mid = next(numbers)
                proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": mid, "method": method, "params": params or {}}) + "\n")
                proc.stdin.flush()
                reply = json.loads(proc.stdout.readline())
                assert reply["id"] == mid, reply
                return reply

            def send(method, params=None):
                return raw(method, params)["result"]

            def run(name, **args):
                result = send("tools/call", {"name": name, "arguments": args})
                assert not result["isError"], result
                return json.loads(result["content"][0]["text"])

            def fails(name, **args):
                result = send("tools/call", {"name": name, "arguments": args})
                assert result["isError"], result
                return result["content"][0]["text"]

            return proc, send, run, fails, raw

        # общий ключ интеграции в /api/mcp не пускают: переходник отдаёт ошибку JSON-RPC с кодом 401, инструментов нет
        shared_mcp, _, _, _, shared_raw = open_mcp(shared["token"])
        refused = shared_raw("tools/list")
        assert refused["error"]["code"] == 401 and "result" not in refused, refused
        shared_mcp.stdin.close(); shared_mcp.wait(timeout=5)

        # прежний путь mcp/opencrm_mcp.py и прежние переменные OPENCRM_* работают без правок у пользователя
        old_mcp, _, _, _, old_raw = open_mcp(key["token"], "opencrm_mcp.py", "OPENCRM_URL", "OPENCRM_TOKEN")
        old_list = old_raw("tools/list")
        assert len(old_list["result"]["tools"]) > 0, old_list
        old_mcp.stdin.close(); old_mcp.wait(timeout=5)

        mcp, rpc, tool, _, _ = open_mcp(key["token"])

        init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}})
        assert init["serverInfo"]["name"] == "today-crm"
        mcp.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n"); mcp.stdin.flush()
        names = {t["name"] for t in rpc("tools/list")["tools"]}
        assert {"list_leads", "get_lead", "list_events", "list_notes", "list_pipelines", "stage_times",
                "list_loss_reasons", "list_tags", "report", "compare_managers", "reaction"} <= names, names

        assert tool("list_pipelines")["_embedded"]["pipelines"][0]["id"] == pipeline["id"]
        leads = tool("list_leads", pipeline_id=pipeline["id"], **{"with": ["contacts", "stage_times"]}, all_pages=True)
        lead = leads["_embedded"]["leads"][0]
        assert lead["status_id"] == stages[1]["id"] and lead["_embedded"]["contacts"][0]["id"] == contact["id"]
        assert len(lead["_embedded"]["stage_path"]) == 2
        events = tool("list_events", type="lead_status_changed", entity_id=deal["id"], created_from="2020-01-01")
        assert events["_embedded"]["events"][0]["value_after"][0]["lead_status"]["id"] == stages[1]["id"]
        into = tool("list_events", pipeline_id=pipeline["id"], to_status_id=stages[1]["id"], all_pages=True)
        assert into["_total_items"] == 1
        notes = tool("list_notes", lead_id=deal["id"])
        assert notes["_embedded"]["notes"][0]["params"]["text"] == "Ждёт КП"
        assert tool("get_contact", contact_id=contact["id"])["_embedded"]["leads"] == [{"id": deal["id"]}]
        times = tool("stage_times", pipeline_id=pipeline["id"])
        assert any(s["status_id"] == stages[1]["id"] and s["leads_now"] == 1 for s in times["_embedded"]["stages"])
        assert tool("search", query="MCP")["leads"][0]["id"] == deal["id"]
        mine = tool("list_leads", created_by=me["id"], order_by="id", order="desc", **{"with": ["loss_reason"]})
        assert mine["_embedded"]["leads"][0]["created_by"] == me["id"]
        assert tool("list_leads", price_from=10000).get("empty") is True
        assert any(r["name"] == "Дорого" for r in tool("list_loss_reasons")["_embedded"]["loss_reasons"])
        assert [t["name"] for t in tool("list_tags")["_embedded"]["tags"]] == ["VIP"]
        contact_notes = tool("list_notes", entity="contacts", entity_id=contact["id"])
        assert contact_notes["_embedded"]["notes"][0]["params"]["text"] == "Любит звонки утром"
        assert tool("list_contacts", query="8 000 000 00 02").get("empty") is True
        assert tool("list_companies", query="8 000 000 00 02")["_embedded"]["companies"][0]["id"] == company["id"]
        price = tool("list_events", type="sale_field_changed", entity_id=deal["id"])["_embedded"]["events"][0]
        assert price["value_after"] == [{"sale_field_value": {"sale": 5000}}], price
        report = tool("report", pipeline_id=pipeline["id"], with_deals=True)
        assert report["total"]["leads"] == 1 and report["deals"][0]["id"] == deal["id"]
        assert tool("report", **{"from": "2020-01-01", "to": "2020-01-31"})["total"]["leads"] == 0
        assert pipeline["id"] in tool("compare_managers")["pipeline_id"]
        reaction = tool("reaction", pipeline_id=[pipeline["id"]])
        assert reaction["total"]["leads"] == 1 and "median_business_seconds" in reaction["total"]
        mine_times = tool("stage_times", pipeline_id=pipeline["id"], responsible_user_id=me["id"])["_embedded"]["stages"]
        assert any("business_seconds" in x for s_ in mine_times for x in s_["longest_now"])
        empty = tool("list_leads", ids=[999999])
        assert empty.get("empty") is True
        # фильтры экрана и новые разделы (0.4.0)
        assert {"list_unsorted", "list_history", "aggregate"} <= names, names
        assert tool("list_leads", tags=["VIP"], preset="open", with_total=True)["_total_items"] == 1
        assert tool("list_leads", query="ждёт кп")["_embedded"]["leads"][0]["id"] == deal["id"]  # примечание сделки
        assert tool("list_leads", tasks="overdue").get("empty") is True
        assert tool("list_leads", only_deleted=True).get("empty") is True
        unsorted = tool("list_unsorted", query="8 (911) 000 11 22")
        assert unsorted["_total_items"] == 1 and unsorted["_embedded"]["unsorted"][0]["metadata"]["contact_name"] == "Гость"
        history = tool("list_history", entity_type="leads", entity_id=deal["id"], all_pages=True)
        assert history["_total_items"] >= 2 and all(h["entity_id"] == deal["id"] for h in history["_embedded"]["history"])
        groups = tool("aggregate", entity="leads", group_by=["status_id", "created_month"], filter={"tags": ["VIP"]})
        assert groups["_total"]["count"] == 1 and groups["_embedded"]["groups"][0]["keys"]["status_id"] == stages[1]["id"]
        assert groups["_embedded"]["groups"][0]["price_sum"] == 5000
        by_status = tool("aggregate", entity="unsorted", group_by=["status"], filter={"state": "all"})
        assert by_status["_embedded"]["groups"] == [{"keys": {"status": "pending"}, "count": 1}]
        assert tool("aggregate", entity="tasks", filter={"state": "open"})["_total"]["count"] == 1
        # пункты чек-листа задачи и кто их отметил (with_checklist → with=checklist); без него пунктов нет
        checked = tool("list_tasks", ids=[task["id"]], with_checklist=True)["_embedded"]["tasks"][0]["_embedded"]["checklist"]
        assert [(c["text"], c["is_done"], c["done_by"]) for c in checked] == [("Цены", True, me["id"]), ("Фото", False, None)], checked
        assert isinstance(checked[0]["done_at"], int) and checked[1]["done_at"] is None
        assert "_embedded" not in tool("list_tasks", ids=[task["id"]])["_embedded"]["tasks"][0]
        deleted_too = tool("list_tasks", ids=[task["id"]], only_deleted=True, with_checklist=True)
        assert deleted_too.get("empty") is True, deleted_too
        # звонки и переписка — только чтение: list_communications и get_lead с with=communications
        week_ago = time.strftime("%Y-%m-%d", time.gmtime(time.time() - 7 * 86400))  # период — не длиннее 31 дня
        assert "list_communications" in names, names
        comms = tool("list_communications", lead_id=deal["id"])["_embedded"]["communications"]
        assert [(c["kind"], c["text"], c["lead_id"]) for c in comms] == [("call", "Клиент перезвонил", deal["id"])], comms
        assert isinstance(comms[0]["created_at"], int) and "recording_url" not in comms[0], comms
        by_period = tool("list_communications", date_from=week_ago, kind="call")["_embedded"]["communications"]
        assert [c["id"] for c in by_period] == [comms[0]["id"]], by_period
        card = tool("get_lead", lead_id=deal["id"], **{"with": ["communications"]})
        assert card["_embedded"]["communications"] == comms and card["communications_next_before_id"] is None, card
        bad_group = rpc("tools/call", {"name": "aggregate", "arguments": {"entity": "leads", "group_by": ["password_hash"]}})
        assert bad_group["isError"]
        bad = rpc("tools/call", {"name": "list_events", "arguments": {"created_from": "вчера"}})
        assert bad["isError"]
        with open(os.path.join(FORK, "package.json")) as f:
            assert init["serverInfo"]["version"] == json.load(f)["version"], init

        # --- второй проход: личный ключ менеджера ---
        write_names = {"move_lead_stage", "add_task", "complete_task", "add_note"}
        assert write_names <= names, names

        role = next(r for r in call("/roles") if r.get("builtin") == "manager")
        password = secrets.token_hex(12)
        manager = call("/users", "POST", {"name": "Менеджер Мария", "email": "manager@example.test", "password": password, "role_id": role["id"]})
        own = call("/deals", "POST", {"name": "Сделка менеджера", "stage_id": stages[0]["id"], "owner_id": manager["id"]})
        manager_jar = http.cookiejar.CookieJar()
        manager_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(manager_jar))
        login = urllib.request.Request(base + "/login", method="POST", data=json.dumps({"email": "manager@example.test", "password": password}).encode(),
                                       headers={"Content-Type": "application/json"})
        manager_opener.open(login, timeout=10).read()
        issue = urllib.request.Request(base + "/me/keys", method="POST", data=json.dumps({"kind": "mcp", "name": "Тест"}).encode(),
                                       headers={"Content-Type": "application/json"})
        personal = json.loads(manager_opener.open(issue, timeout=10).read())
        mine_mcp, mine_rpc, mine, mine_fails, mine_raw = open_mcp(personal["token"])
        assert write_names <= {t["name"] for t in mine_rpc("tools/list")["tools"] if not t["annotations"]["readOnlyHint"]}
        seen = mine("list_leads", all_pages=True)["_embedded"]["leads"]
        assert [x["id"] for x in seen] == [own["id"]], seen
        mine("move_lead_stage", lead_id=own["id"], status_id=stages[1]["id"])
        assert mine("get_lead", lead_id=own["id"])["status_id"] == stages[1]["id"]
        foreign = mine_fails("move_lead_stage", lead_id=deal["id"], status_id=stages[2]["id"])
        assert "Не найдено или нет доступа" in foreign, foreign
        assert tool("get_lead", lead_id=deal["id"])["status_id"] == stages[1]["id"]
        made = mine("add_task", text="Позвонить менеджеру", complete_till="2030-01-15 12:00", lead_id=own["id"], task_type="Связаться")
        assert isinstance(made["id"], int)
        row = next(x for x in mine("list_tasks", ids=[made["id"]])["_embedded"]["tasks"])
        assert row["text"] == "Позвонить менеджеру" and row["entity_id"] == own["id"], row
        mine("complete_task", task_id=made["id"], result="Дозвонился")
        done = mine("list_tasks", ids=[made["id"]])["_embedded"]["tasks"][0]
        assert done["is_completed"] is True and done["result"]["text"] == "Дозвонился", done
        mine("add_note", lead_id=own["id"], text="Записал агент")
        assert mine("list_notes", lead_id=own["id"])["_embedded"]["notes"][0]["params"]["text"] == "Записал агент"
        by_agent = [i for i in call(f"/reports/journal?q={urllib.parse.quote('Сделка менеджера')}") if i.get("via") == "mcp"]
        assert by_agent and all(i["user_id"] == manager["id"] for i in by_agent), by_agent
        no_rights = mine_fails("add_note", lead_id=deal["id"], text="Чужая сделка")
        assert "Не найдено или нет доступа" in no_rights, no_rights
        foreign_comms = mine_fails("list_communications", lead_id=deal["id"])
        assert "Не найдено или нет доступа" in foreign_comms, foreign_comms
        assert mine("list_communications", date_from=week_ago).get("empty") is True
        # новая ревизия через переходник: server/discover с _meta отдаёт instructions с именем менеджера
        meta = {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}
        found = mine_raw("server/discover", {"_meta": meta})["result"]
        assert "Менеджер Мария" in found["instructions"], found
        named = mine_raw("tools/call", {"name": "list_pipelines", "arguments": {}, "_meta": meta})["result"]
        assert not named["isError"], named
        # отозванный ключ: ответ JSON-RPC с кодом 401
        manager_opener.open(urllib.request.Request(base + f"/me/keys/{personal['id']}", method="DELETE"), timeout=10).read()
        revoked = mine_raw("tools/list")
        assert revoked["error"]["code"] == 401, revoked
        mine_mcp.stdin.close(); mine_mcp.wait(timeout=5)
        mcp.stdin.close(); mcp.wait(timeout=5)

        # скрипт отдаётся для скачивания без кэша
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/mcp/today-crm.py", timeout=10) as r:
            assert r.headers["Cache-Control"] == "no-cache" and r.read() == open(os.path.join(HERE, "today_crm_mcp.py"), "rb").read()
        print(f"MCP today CRM: всё в порядке, инструментов {len(names)}")
    finally:
        server.terminate()
        server.wait(timeout=5)


if __name__ == "__main__":
    main()
