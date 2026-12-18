#!/usr/bin/env python3
"""Сжатие вложений выгрузки перед переносом, чтобы не занимать лишнее место на сервере.

  python3 -I tools/import/amo_compress_files.py <папка выгрузки> [...]

Только Мак (системная sips). Скриншоты PNG и снимки HEIC у открытых сделок (и у контактов и компаний) переводятся в JPEG
качеством 85% с тем же разрешением; PNG остаётся, если JPEG не вышел меньше. Файлы закрытых сделок не трогает: их
загрузчик с --open-files-only не переносит. Новое имя файла пишет в files_converted.json ({id примечания: имя .jpg}),
загрузчик берёт его оттуда. Повторный запуск уже сжатое не трогает.
"""
import json
import os
import subprocess
import sys

CLOSED = (142, 143)  # «Успешно реализовано», «Закрыто и не реализовано» в прежней CRM


def main():
    for exp in sys.argv[1:]:
        leads = {l["id"]: l for l in json.load(open(os.path.join(exp, "leads.json"), encoding="utf-8"))}
        notes = json.load(open(os.path.join(exp, "notes.json"), encoding="utf-8"))
        path = os.path.join(exp, "files_converted.json")
        done = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
        before = after = 0
        for ent, items in notes.items():
            for n in items:
                if n["note_type"] != "attachment" or str(n["id"]) in done:
                    continue
                if ent == "leads" and leads.get(n["entity_id"], {}).get("status_id") in CLOSED:
                    continue
                src = os.path.join(exp, "files", str(n["id"]))
                p = n.get("params") or {}
                name = p.get("original_name") or p.get("file_name") or ""
                base, ext = os.path.splitext(name)
                if not os.path.exists(src) or ext.lower() not in (".png", ".heic", ".heif"):
                    continue
                tmp = src + ".jpg"
                r = subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "85", src, "--out", tmp],
                                   capture_output=True)
                if r.returncode or not os.path.exists(tmp):
                    print(f"не сжался {n['id']}: {r.stderr.decode()[:120]}")
                    continue
                old, new = os.path.getsize(src), os.path.getsize(tmp)
                if new >= old and ext.lower() == ".png":
                    os.remove(tmp)
                    continue
                os.replace(tmp, src)
                os.chmod(src, 0o600)
                done[str(n["id"])] = (base or f"file-{n['id']}") + ".jpg"
                before, after = before + old, after + new
        json.dump(done, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        print(f"{exp}: сжато {len(done)} файлов, {before / 2**20:.1f} → {after / 2**20:.1f} МБ")


if __name__ == "__main__":
    main()
