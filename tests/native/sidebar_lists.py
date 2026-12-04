"""Compare SQLite sidebar pages with the indexed native 0.171.0 list APIs."""
import argparse
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
from uuid import UUID

from phase7 import Server
from phase7b import Commands

SCRIPTS = Path(__file__).resolve().parents[2] / "src/history/scripts"
SOURCE = "\n".join((SCRIPTS / name).read_text(encoding="utf-8") for name in ("macos.py", "windows.py", "storage.py", "thread-list.py"))
PIN = "01984de2-8f74-7c91-a3b2-5c5e937cf318"


def thread_id(number):
    return str(UUID(int=number))


def populate(db, workspace, project, empty):
    def add(number, **changes):
        rollout = workspace / f"{number}.jsonl"
        rollout.touch()
        values = dict(id=thread_id(number), rollout_path=str(rollout),
                      source="vscode", model_provider="fixture", cwd=str(workspace), title="Shared title",
                      preview="Sample prompt", sandbox_policy="{}", approval_mode="never",
                      updated_at=1700000000, created_at=1700000000, recency_at=1700000000,
                      updated_at_ms=1700000000123, created_at_ms=1700000000456, recency_at_ms=1700000000789,
                      project_id=project)
        values.update(changes)
        db.execute(f"INSERT INTO threads ({', '.join(values)}) VALUES ({', '.join('?' for _ in values)})",
                   tuple(values.values()))

    for index in range(1, 86):
        add(index, cwd=str(workspace / "second") if index % 2 == 0 else str(workspace),
            model_provider="second" if index % 2 == 0 else "fixture")
    add(100, preview="")
    add(101, archived=1, preview="", project_id=empty)
    add(102, attached_thread_parent_id=thread_id(1))
    add(103, source="exec")
    add(104, source='{"subagent":"review"}')
    add(105, source='{"custom":"atlas"}', name="needle", project_id=None)
    add(106, source='{"custom":"chatgpt"}', title="needle")
    add(107, preview="needle")
    add(108, preview="", thread_section_id=PIN, section_position=3)
    for number, position in [(7, 4), (1, 2), (2, 1)]:
        db.execute("UPDATE threads SET thread_section_id=?, section_position=? WHERE id=?",
                   (PIN, position, thread_id(number)))
    db.executemany("INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)",
                   [(thread_id(1), "", "unread-start"), (thread_id(2), thread_id(200), "unread-turn"),
                    (thread_id(3), None, "read")])


def rpc_pages(fetch):
    cursor = None
    seen = set()
    while True:
        page, cursor = fetch(cursor)
        yield page
        if cursor is None:
            return
        key = json.dumps(cursor)
        assert key not in seen, key
        seen.add(key)


def compare(cli):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as temporary:
        workspace, home = [Path(temporary) / path for path in ("workspace", "home")]
        workspace.mkdir()
        (workspace / "second").mkdir()
        home.mkdir(mode=0o700)
        (home / "config.toml").write_text("features.plugins = false\n")
        with Server(cli, workspace, home) as server:
            project = server.result("project/create", name="Members", roots=[{"path": str(workspace)}],
                                    idempotencyKey="members")["project"]["id"]
            empty = server.result("project/create", name="Empty", roots=[], idempotencyKey="empty")["project"]["id"]
            server.result("project/move", projectId=empty, beforeProjectId=project)
            with sqlite3.connect(home / "state_5.sqlite") as db:
                populate(db, workspace, project, empty)

            commands = Commands(server, workspace)

            def sqlite_page(feature, cursor=None, **params):
                args = dict(codexHome=str(home), sqliteHome="", cursor=cursor, feature=feature, **params)
                result, output, stderr, caps = commands.finish(commands.start(
                    SOURCE, json.dumps(args), cap=524289, timeout=10_000,
                    overrides={"sandboxPolicy": {"type": "dangerFullAccess"}},
                ))
                assert result["exitCode"] == 0 and not caps and not stderr, (result, stderr)
                page = json.loads(output)
                assert "status" not in page, page
                return page

            for name, filters in [
                ("ordinary", {}),
                ("ordinary", {"modelProviders": ["fixture"]}),
                ("archived", {"archived": True, "modelProviders": ["fixture"]}),
                ("projectMembers", {"projectId": project, "sortKey": "created_at", "modelProviders": ["second"]}),
                ("pinnedMembers", {"sectionId": PIN, "sortKey": "section_position",
                                   "sortDirection": "asc", "modelProviders": ["second"]}),
                ("cwd", {"cwd": str(workspace)}),
                ("archived", {"archived": True}),
                ("projectMembers", {"projectId": project, "sortKey": "created_at"}),
                ("pinnedMembers", {"sectionId": PIN, "sortKey": "section_position", "sortDirection": "asc"}),
                ("search", {"searchTerm": "needle"}),
                ("projectTitles", {"searchTerm": "needle", "projectId": project}),
                ("ascending", {"sortKey": "created_at", "sortDirection": "asc"}),
            ]:
                params = dict(archived=False, sortKey="updated_at", sortDirection="desc") | filters

                def sql(cursor):
                    page = sqlite_page(name, cursor, **params)
                    return page, page["cursor"]

                def native(cursor):
                    page = server.result("thread/list", cursor=cursor, limit=40, useStateDbOnly=True,
                                         **({"modelProviders": []} | params))
                    return page, page.get("nextCursor")

                pages = list(rpc_pages(sql))
                expected = list(rpc_pages(native))
                sql_ids = [row[0] for page in pages for row in page["rows"]]
                native_ids = [thread["id"] for page in expected for thread in page["data"]]
                assert sql_ids and len(sql_ids) == len(set(sql_ids)) and sql_ids == native_ids, (
                    name, len(sql_ids), len(native_ids), set(sql_ids) ^ set(native_ids))
                native_providers = {thread["id"]: thread["modelProvider"]
                                    for page in expected for thread in page["data"]}
                for page in pages:
                    assert all(row[7] == native_providers[row[0]] for row in page["rows"])
                    for id, (position, revision) in page["receipts"].items():
                        receipt = next(page["readStates"][id] for page in expected if id in page["readStates"])
                        first = None if position is None else {"type": "threadStart"} if position == "" else {
                            "type": "turn", "turnId": position}
                        assert receipt == {"firstUnread": first, "revision": revision}, (name, id, receipt)
                print(f"{name} {params.get('modelProviders', 'all providers')}: {len(sql_ids)} IDs in matching order")

            for sort, direction in [("position", "asc"), ("recencyAt", "desc")]:
                params = dict(sortKey=sort, sortDirection=direction)
                actual = sqlite_page("projects", **params)["rows"]
                expected = server.result("project/list", cursor=None, limit=40, **params)["data"]
                assert actual == expected, (sort, actual, expected)
                print(f"projects/{sort}: roots, empty projects and order match")
            native_sections = server.result("threadSection/list", cursor=None, limit=40)["data"]
            assert sqlite_page("pinned") == {"available": any(item["id"] == PIN for item in native_sections)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", required=True)
    compare(parser.parse_args().codex)
