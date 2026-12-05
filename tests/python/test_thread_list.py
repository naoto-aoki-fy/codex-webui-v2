"""Exercise the read-only sidebar helper with the same source sent to App Server."""
import json
from io import StringIO
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import unittest

SCRIPTS = Path(__file__).resolve().parents[2] / "src/history/scripts"
SOURCE = "\n".join((SCRIPTS / name).read_text(encoding="utf-8") for name in ("macos.py", "windows.py", "storage.py", "thread-list.py"))
PIN = "01984de2-8f74-7c91-a3b2-5c5e937cf318"


class ThreadListTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.index = self.home / "SQLite 日本語"
        self.index.mkdir()
        self.path = self.index / "state_5.sqlite"
        self.writer = sqlite3.connect(self.path)
        self.addCleanup(self.writer.close)
        self.writer.executescript(f"""
            PRAGMA journal_mode = WAL;
            CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT NOT NULL,
                preview TEXT NOT NULL, cwd TEXT COLLATE NOCASE NOT NULL, source TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
                recency_at_ms INTEGER NOT NULL, archived INTEGER NOT NULL,
                attached_thread_parent_id TEXT, project_id TEXT, thread_section_id TEXT,
                section_position INTEGER, thread_source TEXT);
            CREATE TABLE projects (id TEXT PRIMARY KEY, position INTEGER, name TEXT,
                metadata TEXT, created_at_ms INTEGER, updated_at_ms INTEGER);
            CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
            CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT);
            CREATE TABLE thread_read_receipts (thread_id TEXT, first_unread_turn TEXT, revision TEXT);
            INSERT INTO thread_sections VALUES ('{PIN}', 'Renamed'), ('custom', 'Pinned');
        """)

    def insert(self, id, **fields):
        row = dict(id=id, name=None, title="Same title", preview="Prompt", cwd="/workspace",
                   source="cli", updated_at_ms=1245, created_at_ms=1234, recency_at_ms=5000,
                   archived=0, attached_thread_parent_id=None, project_id=None,
                   thread_section_id=None, section_position=None)
        row.update(fields)
        self.writer.execute(f"INSERT INTO threads ({','.join(row)}) VALUES ({','.join('?' for _ in row)})",
                            tuple(row.values()))

    def fetch_json(self, *, inherited=None, **options):
        request = dict(codexHome=str(self.home), sqliteHome=str(self.index), feature="ordinary",
                       archived=False, cursor=None, sortKey="updated_at", sortDirection="desc")
        request.update(options)
        env = dict(os.environ, CODEX_SQLITE_HOME=str(self.index) if inherited is None else inherited)
        bootstrap = "import sys; exec(compile(sys.stdin.buffer.read(), '<fixture>', 'exec'))"
        result = subprocess.run([sys.executable, "-I", "-c", bootstrap, json.dumps(request)],
                                input=SOURCE, env=env, check=True, capture_output=True, encoding="utf-8")
        return result.stdout

    def fetch(self, **options):
        return json.loads(self.fetch_json(**options))

    def ids(self, **request):
        return [row[0] for row in self.fetch(**request)["rows"]]

    def test_enumerates_all_exact_paths_across_batches_with_eligible_recency(self):
        for i in range(45):
            self.insert(f"recent-{i:02}", cwd="/a/main", updated_at_ms=5000)
            self.insert(f"archived-{i:02}", cwd=f"/archive/{i:02}", archived=1)
        self.insert("old", cwd="/b/main", updated_at_ms=1)
        self.insert("case", cwd="/B/main", source="exec")
        self.insert("attached", cwd="/only-attached", attached_thread_parent_id="old")
        self.writer.commit()
        self.assertEqual({row[2] for row in self.fetch()["rows"]}, {"/a/main"})

        first = self.fetch(feature="directoryPaths")
        self.assertEqual(len(first["rows"]), 40)
        self.assertEqual(first["cursor"], first["rows"][-1][0])
        last = self.fetch(feature="directoryPaths", cursor=first["cursor"])
        self.assertIsNone(last["cursor"])
        self.assertEqual(first["rows"] + last["rows"],
                         [["/B/main", None], ["/a/main", 5000], *([f"/archive/{i:02}", None] for i in range(45)),
                          ["/b/main", 1], ["/only-attached", None]])
        self.assertEqual(self.ids(feature="directoryThreads", cwd="/b/main"), ["old"])
        self.assertEqual(self.ids(feature="directoryThreads", cwd="/B/main"), [])

        self.writer.executescript("DROP TABLE threads; CREATE TABLE threads(cwd TEXT); INSERT INTO threads VALUES ('/only');")
        self.assertEqual(self.fetch(feature="directoryPaths"), {"status": "unsupported"})
        self.assertEqual(self.fetch(feature="directoryThreads", cwd="/only"), {"status": "unsupported"})

    def test_directory_pages_filter_before_limit_and_keep_recency_independent_of_sort(self):
        self.writer.execute("ALTER TABLE threads ADD COLUMN model_provider TEXT")
        for cwd, count in [("/zero", 0), ("/five", 5), ("/six", 6)]:
            for i in range(count):
                self.insert(f"{cwd}-{i}", cwd=cwd, model_provider="selected")
            self.insert(f"{cwd}-pin", cwd=cwd, model_provider="selected", thread_section_id=PIN, updated_at_ms=9000)
            self.insert(f"{cwd}-other", cwd=cwd, model_provider="other", updated_at_ms=9000)
            self.insert(f"{cwd}-archived", cwd=cwd, model_provider="selected", archived=1, updated_at_ms=9000)
            self.insert(f"{cwd}-empty", cwd=cwd, model_provider="selected", preview="", updated_at_ms=9000)
        self.writer.commit()

        self.assertEqual(self.fetch(feature="directoryPaths", modelProviders=["selected"])["rows"],
                         [["/five", 1245], ["/six", 1245], ["/zero", None]])
        self.assertEqual(self.fetch(feature="directoryPaths", modelProviders=["other"])["rows"],
                         [["/five", 9000], ["/six", 9000], ["/zero", 9000]])
        self.assertEqual(self.fetch(feature="directoryPaths", modelProviders=["absent"])["rows"],
                         [["/five", None], ["/six", None], ["/zero", None]])

        for cwd, count in [("/zero", 0), ("/five", 5), ("/six", 6)]:
            for key, direction in [("updated_at", "desc"), ("created_at", "asc"), ("title", "asc"), ("title", "desc")]:
                with self.subTest(cwd=cwd, key=key, direction=direction):
                    request = dict(feature="directoryThreads", cwd=cwd, modelProviders=["selected"],
                                   sortKey=key, sortDirection=direction)
                    first = self.fetch(**request)
                    self.assertEqual(len(first["rows"]), min(5, count))
                    self.assertEqual(first["latestUpdate"], 1245 if count else None)
                    self.assertEqual(first["cursor"] is not None, count > 5)
                    rows = first["rows"]
                    if first["cursor"]:
                        second = self.fetch(**request, cursor=first["cursor"])
                        self.assertIsNone(second["cursor"])
                        self.assertEqual(len(second["rows"]), 1)
                        rows = rows + second["rows"]
                    self.assertEqual([row[0] for row in rows],
                                     sorted((f"{cwd}-{i}" for i in range(count)), reverse=direction == "desc"))

        self.insert("newest-by-update", cwd="/six", model_provider="selected", title="Z", updated_at_ms=2345)
        self.writer.commit()
        page = self.fetch(feature="directoryThreads", cwd="/six", modelProviders=["selected"],
                          sortKey="title", sortDirection="asc")
        self.assertNotIn("newest-by-update", [row[0] for row in page["rows"]])
        self.assertEqual(page["latestUpdate"], 2345)

    def test_filters_provider_before_paginating_projects_pins_and_archives(self):
        self.writer.execute("ALTER TABLE threads ADD COLUMN model_provider TEXT")
        for i in range(85):
            self.insert(f"thread-{i:03}", model_provider="beta" if i % 2 else "alpha",
                        project_id="project", thread_section_id=PIN, section_position=i)
        self.insert("archived-alpha", model_provider="alpha", archived=1)
        self.insert("archived-beta", model_provider="beta", archived=1)
        self.writer.commit()
        filters = dict(modelProviders=["alpha"], projectId="project", sectionId=PIN,
                       sortKey="section_position", sortDirection="asc")
        first = self.fetch(**filters)
        second = self.fetch(**filters, cursor=first["cursor"])
        self.assertEqual(len(first["rows"]), 40)
        self.assertEqual([row[0] for row in second["rows"]], ["thread-080", "thread-082", "thread-084"])
        self.assertTrue(all(row[7] == "alpha" for row in first["rows"] + second["rows"]))
        self.assertIsNone(second["cursor"])
        self.assertEqual(self.ids(archived=True, modelProviders=["beta"]), ["archived-beta"])

    def test_list_queries_run_past_the_default_sqlite_deadline(self):
        for i in range(100):
            self.insert(f"thread-{i:03}")
        self.writer.commit()
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        clock = iter(range(100))
        helper["time"] = SimpleNamespace(monotonic=lambda: next(clock))
        request = dict(codexHome=str(self.home), sqliteHome=str(self.index), feature="ordinary",
                       archived=False, cursor=None, sortKey="updated_at", sortDirection="desc")

        page = helper["sidebar_list"](request)
        self.assertEqual(len(page["rows"]), 40)
        self.assertEqual(page["rows"][0][0], "thread-099")
        parts = helper["path_parts"](str(self.index))
        with helper["database"](parts, "state_5.sqlite", {}) as conn:
            with self.assertRaisesRegex(sqlite3.OperationalError, "interrupted"):
                helper["thread_page"](conn, request)

    def test_interactive_attached_and_empty_rules(self):
        for id, source in [("cli", "cli"), ("vscode", "vscode"), ("atlas", '{"custom":"atlas"}'),
                           ("chatgpt", '{"custom":"chatgpt"}'), ("exec", "exec"), ("mcp", "mcp"),
                           ("subagent", '{"subagent":"review"}'), ("unknown", "unknown")]:
            self.insert(id, source=source)
        self.insert("attached", attached_thread_parent_id="cli", thread_section_id=PIN)
        self.insert("empty", preview="", thread_section_id=PIN)
        self.insert("archive", preview="", archived=1)
        self.insert("archived-child", archived=1, attached_thread_parent_id="cli")
        self.insert("archive-exec", archived=1, source="exec")
        self.writer.commit()
        self.assertEqual(self.ids(), ["vscode", "cli", "chatgpt", "atlas"])
        self.assertEqual(self.ids(archived=True), ["archive"])
        self.assertEqual(self.ids(sectionId=PIN, sortKey="section_position", sortDirection="asc"), ["empty"])
        self.assertEqual(self.ids(searchTerm="Same"), ["vscode", "cli", "chatgpt", "atlas"])

    def test_page_boundaries_by_id_for_equal_timestamps_and_titles(self):
        for i in range(85):
            self.insert(f"thread-{i:02}", cwd=f"/workspace/{i % 2}")
        self.writer.commit()
        before = {p: p.read_bytes() for p in [self.path, self.path.with_name("state_5.sqlite-wal")]}
        for sort, direction in [("updated_at", "desc"), ("created_at", "asc"), ("title", "desc")]:
            cursor, ids = None, []
            for size in [40, 40, 5]:
                page = self.fetch(cursor=cursor, sortKey=sort, sortDirection=direction)
                self.assertEqual(len(page["rows"]), size)
                cursor = page["cursor"]
                ids.extend(row[0] for row in page["rows"])
                if size == 40:
                    self.assertEqual(cursor, [{"updated_at": 1245, "created_at": 1234,
                                                "title": "Same title"}[sort], ids[-1]])
            self.assertIsNone(cursor)
            self.assertEqual(ids, sorted((f"thread-{i:02}" for i in range(85)), reverse=direction == "desc"))
        page = self.fetch(cwd="/workspace/0")
        self.assertEqual(len(page["rows"]), 40)
        self.assertEqual(self.ids(cwd="/workspace/0", cursor=page["cursor"]), ["thread-04", "thread-02", "thread-00"])
        self.assertEqual({p: p.read_bytes() for p in before}, before)

    def test_project_roots_membership_recency_and_manual_order(self):
        for id, position in [("first", 0), ("recent", 2), ("empty", 1)]:
            self.writer.execute("INSERT INTO projects VALUES (?, ?, 'Same', '{}', 2000, 3000)", (id, position))
        self.writer.executemany("INSERT INTO project_roots VALUES ('recent', ?, ?)", [(2, "/other"), (1, "/root")])
        self.insert("member", project_id="first", cwd="/root/shared", recency_at_ms=5200)
        self.insert("assigned", project_id="recent", cwd="/different", recency_at_ms=5800)
        self.insert("unassigned", cwd="/root")
        self.insert("archived", project_id="empty", archived=1, recency_at_ms=9000)
        self.writer.commit()
        recent = self.fetch(feature="projects", sortKey="recencyAt")["rows"]
        self.assertEqual([p["id"] for p in recent], ["recent", "first", "empty"])
        self.assertEqual([p["recencyAt"] for p in recent], [5, 5, None])
        self.assertEqual(recent[0]["roots"], [{"path": "/root"}, {"path": "/other"}])
        manual = self.fetch(feature="projects", sortKey="position")["rows"]
        self.assertEqual([p["id"] for p in manual], ["first", "empty", "recent"])
        self.assertEqual(self.ids(projectId="recent"), ["assigned"])
        self.assertEqual(self.ids(projectId=None), ["unassigned"])

    def test_project_cursor_with_more_than_one_page_of_empty_projects(self):
        self.writer.executemany("INSERT INTO projects VALUES (?, ?, 'Same', '{}', 2000, 3000)",
                                [(f"project-{i:02}", i) for i in range(45)])
        self.writer.commit()
        for key in ["position", "recencyAt"]:
            first = self.fetch(feature="projects", sortKey=key)
            second = self.fetch(feature="projects", sortKey=key, cursor=first["cursor"])
            self.assertEqual(len(first["rows"]), 40)
            self.assertIsNone(second["cursor"])
            ids = [p["id"] for p in first["rows"] + second["rows"]]
            self.assertEqual(ids, sorted(ids, reverse=key == "recencyAt"))
            self.assertEqual(len(set(ids)), 45)

    def test_pins_and_title_search_and_receipts(self):
        self.insert("name", name="needle", thread_section_id=PIN, section_position=5)
        self.insert("title", title="needle", thread_section_id=PIN, section_position=2)
        self.insert("preview", preview="needle", thread_section_id="custom", section_position=0)
        self.insert("other", title="Needle", project_id="recent")
        self.writer.executemany("INSERT INTO thread_read_receipts VALUES (?, ?, ?)",
                                [("name", "", "r1"), ("title", "turn-a", "r2"), ("preview", None, "r3")])
        self.writer.commit()
        self.assertEqual(self.fetch(feature="pinned"), {"available": True})
        self.assertEqual(self.ids(sectionId=PIN, sortKey="section_position", sortDirection="asc"), ["title", "name"])
        self.assertEqual(self.ids(searchTerm="needle"), ["title", "preview", "name"])
        self.assertEqual(self.ids(searchTerm="Needle", projectId="recent"), ["other"])
        self.assertEqual(self.ids(searchTerm="%"), [])
        self.assertEqual(self.fetch()["receipts"],
                         {"name": ["", "r1"], "title": ["turn-a", "r2"], "preview": [None, "r3"],
                          "other": [None, "initial:other"]})

    def test_read_receipts_include_only_target_sources_with_saved_or_initial_status(self):
        expected = {}
        ids = []
        for label, source in [("null", None), ("user", "user"), ("automation", "automation")]:
            saved = f"{label}-saved"
            initial = f"{label}-initial"
            ids.extend([saved, initial])
            self.insert(saved, thread_source=source)
            self.insert(initial, thread_source=source)
            self.writer.execute("INSERT INTO thread_read_receipts VALUES (?, ?, ?)", (saved, "", f"rev:{saved}"))
            if source != "automation":
                expected[saved] = ["", f"rev:{saved}"]
                expected[initial] = [None, f"initial:{initial}"]
        self.writer.commit()
        page = self.fetch()
        self.assertEqual([row[0] for row in page["rows"]], sorted(ids, reverse=True))
        self.assertEqual(page["receipts"], expected)
        self.assertEqual(self.fetch(includedThreadIds=["automation-saved"])["receipts"], {})

    def test_missing_source_column_or_receipt_table_yields_unknown_receipts(self):
        self.insert("ordinary")
        self.writer.execute("DROP TABLE thread_read_receipts")
        self.writer.commit()
        without_table = self.fetch()
        self.assertEqual([row[0] for row in without_table["rows"]], ["ordinary"])
        self.assertIsNone(without_table["receipts"])

        self.writer.executescript("""
            CREATE TABLE thread_read_receipts (thread_id TEXT, first_unread_turn TEXT, revision TEXT);
            INSERT INTO thread_read_receipts VALUES ('ordinary', '', 'saved');
            ALTER TABLE threads RENAME TO modern_threads;
            CREATE TABLE threads AS SELECT id, name, title, preview, cwd, source, updated_at_ms,
                created_at_ms, recency_at_ms, archived, attached_thread_parent_id, project_id,
                thread_section_id, section_position FROM modern_threads;
            DROP TABLE modern_threads;
        """)
        without_source = self.fetch()
        self.assertEqual(without_source["rows"], without_table["rows"])
        self.assertIsNone(without_source["receipts"])

    def test_body_search_keeps_long_japanese_previews_out_of_rows_and_cursors(self):
        body = "検索対象の本文"
        for i in range(45):
            self.insert(f"thread-{i:02}", name="", title="", preview=body * 1000)
        self.insert("first", name="Alpha", title="Ignored title", preview=body * 1000)
        self.insert("last", title="Zeta", preview=body * 1000)
        self.insert("unmatched", title="Unmatched")
        self.writer.commit()

        for direction, start, end in [("asc", "first", "last"), ("desc", "last", "first")]:
            request = dict(feature="search", searchTerm=body, sortKey="title", sortDirection=direction)
            first_json = self.fetch_json(**request)
            first = json.loads(first_json)
            self.assertEqual(len(first["rows"]), 40)
            self.assertEqual(first["cursor"], ["New thread", first["rows"][-1][0]])
            self.assertEqual(first["rows"][0][:2], [start, "Alpha" if direction == "asc" else "Zeta"])
            second_json = self.fetch_json(**request, cursor=first["cursor"])
            second = json.loads(second_json)
            self.assertIsNone(second["cursor"])
            rows = first["rows"] + second["rows"]
            middle = sorted((f"thread-{i:02}" for i in range(45)), reverse=direction == "desc")
            self.assertEqual([row[0] for row in rows], [start, *middle, end])
            self.assertTrue(all(row[1] is None for row in rows[1:-1]))
            for response in [first_json, second_json]:
                self.assertNotIn(body, response)
                self.assertNotIn(json.dumps(body)[1:-1], response)
            self.writer.execute("UPDATE threads SET preview = preview || preview WHERE id <> 'unmatched'")
            self.writer.commit()
            self.assertEqual(self.fetch_json(**request), first_json)
            self.assertEqual(self.fetch_json(**request, cursor=first["cursor"]), second_json)

    def test_directory_priority_reads_committed_wal_without_changing_db_or_wal(self):
        # Keep the writer open and flush a transaction solely to the WAL.
        self.writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        self.writer.execute("PRAGMA wal_autocheckpoint = 0")
        main_before = self.path.read_bytes()
        self.insert("日本語", name="WAL only", cwd=str(self.index))
        self.writer.execute("INSERT INTO thread_read_receipts VALUES (?, ?, ?)", ("日本語", "", "wal-revision"))
        self.writer.commit()
        wal = self.path.with_name(self.path.name + "-wal")
        self.assertGreater(wal.stat().st_size, 0)
        self.assertEqual(self.path.read_bytes(), main_before)
        before = [self.path.read_bytes(), wal.read_bytes()]
        with sqlite3.connect(self.home / self.path.name):
            pass
        for override, inherited in [(str(self.index), str(self.home)), ("", str(self.index))]:
            page = self.fetch(sqliteHome=override, inherited=inherited)
            self.assertEqual(page["rows"][0][:3], ["日本語", "WAL only", str(self.index)])
            self.assertEqual(page["receipts"], {"日本語": ["", "wal-revision"]})
        for inherited in ("", "relative"):
            self.assertEqual(self.ids(sqliteHome="", inherited=inherited), [])
        self.assertEqual([self.path.read_bytes(), wal.read_bytes()], before)

    def test_directory_link_reads_same_rows_and_receipts_with_resolved_uri(self):
        self.insert("ordinary")
        self.writer.execute("INSERT INTO thread_read_receipts VALUES ('ordinary', '', 'revision')")
        self.writer.commit()
        link = self.home / "SQLite link"
        if sys.platform == "win32":
            subprocess.run([os.environ["ComSpec"], "/d", "/c", "mklink", "/j", str(link), str(self.index)],
                           check=True, capture_output=True)
            self.addCleanup(link.rmdir)
        else:
            link.symlink_to(self.index, target_is_directory=True)
        expected = self.fetch()
        self.assertEqual(expected["receipts"], {"ordinary": ["", "revision"]})
        self.assertEqual(self.fetch(sqliteHome=str(link)), expected)
        self.assertEqual(self.fetch(sqliteHome="", inherited=str(link)), expected)
        self.assertEqual(self.fetch(sqliteHome="", inherited="", codexHome=str(link)), expected)

        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        parts = helper["sqlite_home"](str(self.home), str(link))
        with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
            with helper["database"](parts, self.path.name, {}) as connection:
                self.assertEqual(connection.execute("SELECT id FROM threads").fetchall(), [("ordinary",)])
            connect.assert_called_once_with(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)

    def test_windows_drive_syntax_accepts_safe_absolute_paths(self):
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        with patch.dict(helper, {"WINDOWS": True}):
            expected = ("D:\\", "SQLite 日本語")
            for path in ("D:/SQLite 日本語/", r"d:\SQLite 日本語", r"\\?\D:\SQLite 日本語"):
                self.assertEqual(helper["path_parts"](path), expected)
            for path in (r"D:relative", r"D:\..\other", r"D:\foo:stream", r"D:\CON.jsonl",
                         r"\\?\GLOBALROOT\Device", r"\\server\share"):
                with self.assertRaises(helper["Unavailable"]):
                    helper["path_parts"](path)

    @unittest.skipIf(sys.platform == "win32", "Windows prevents renaming an open verified directory")
    def test_sqlite_discards_results_if_parent_directory_is_replaced(self):
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        parts = helper["path_parts"](str(self.index))
        with self.assertRaisesRegex(helper["Unavailable"], "changed"):
            with helper["database"](parts, "state_5.sqlite", {}) as connection:
                connection.execute("SELECT id FROM threads").fetchall()
                self.index.rename(self.home / "retired")
                self.index.mkdir()

    @unittest.skipIf(sys.platform == "win32", "Windows symlink creation may require elevated privileges")
    def test_sqlite_rejects_symlinked_db_and_sidecars(self):
        self.writer.close()
        stored = self.home / self.path.name
        self.path.rename(stored)
        self.path.symlink_to(stored)
        self.assertEqual(self.fetch(), {"status": "unsupported"})
        self.path.unlink()
        stored.rename(self.path)
        for suffix in ("-wal", "-shm", "-journal"):
            with self.subTest(suffix=suffix):
                sidecar = self.path.with_name(self.path.name + suffix)
                sidecar.symlink_to(self.path)
                try:
                    self.assertEqual(self.fetch(), {"status": "unsupported"})
                finally:
                    sidecar.unlink()

    @unittest.skipUnless(sys.platform == "linux", "Linux directory rules")
    def test_linux_rejects_rewritable_ancestors_even_through_link(self):
        link = self.home / "alias"
        link.symlink_to(self.index, target_is_directory=True)
        self.assertEqual(self.ids(sqliteHome=str(link)), [])
        original = self.home.stat().st_mode
        try:
            for mode in (0o770, 0o777):
                with self.subTest(mode=oct(mode)):
                    self.home.chmod(mode)
                    self.assertEqual(self.fetch(sqliteHome=str(link)), {"status": "unsupported"})
        finally:
            self.home.chmod(original)

    @unittest.skipUnless(sys.platform == "linux", "Linux directory rules")
    def test_linux_sqlite_checks_ancestor_permissions_and_final_owner(self):
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        self.insert("ordinary")
        self.writer.commit()
        self.home.chmod(0o755)
        self.index.chmod(0o755)
        parts = helper["path_parts"](str(self.index))
        original_fstat = os.fstat

        def directory_owner(path, uid):
            identity = path.stat()

            def fstat(fd):
                info = original_fstat(fd)
                if os.path.samestat(info, identity):
                    return SimpleNamespace(st_uid=uid, st_mode=info.st_mode,
                                           st_dev=info.st_dev, st_ino=info.st_ino, st_size=info.st_size,
                                           st_mtime_ns=info.st_mtime_ns, st_ctime_ns=info.st_ctime_ns)
                return info

            return patch.object(os, "fstat", side_effect=fstat)

        with directory_owner(self.home, 65534):
            with helper["database"](parts, self.path.name, {}) as connection:
                self.assertEqual(connection.execute("SELECT id FROM threads").fetchall(), [("ordinary",)])
            self.home.chmod(0o777)
            with self.assertRaisesRegex(helper["Unavailable"], "unsupported"):
                with helper["database"](parts, self.path.name, {}):
                    self.fail("opened SQLite through a group- and other-writable parent")
            self.home.chmod(0o755)

        unexpected_uid = 65534 if os.geteuid() != 65534 else 1000
        with directory_owner(self.index, unexpected_uid), self.assertRaisesRegex(helper["Unavailable"], "unsupported"):
            with helper["database"](parts, self.path.name, {}):
                self.fail("opened SQLite in a directory with an unexpected owner")

    @unittest.skipUnless(sys.platform == "linux", "Linux directory rules")
    def test_linux_sticky_exception_requires_root_owned_ancestor(self):
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        check = helper["linux_sqlite_check"]
        with patch.object(os, "geteuid", return_value=1000), patch.object(os, "fstat") as fstat:
            fstat.return_value = SimpleNamespace(st_uid=0, st_mode=0o1777)
            check(1, ancestor=True)
            with self.assertRaisesRegex(helper["Unavailable"], "unsupported"):
                check(1, ancestor=False)
            fstat.return_value = SimpleNamespace(st_uid=1000, st_mode=0o700)
            check(2, ancestor=False)
            for uid, mode in ((1000, 0o1777), (65534, 0o1777), (0, 0o777)):
                with self.subTest(uid=uid, mode=oct(mode)):
                    fstat.return_value = SimpleNamespace(st_uid=uid, st_mode=mode)
                    with self.assertRaisesRegex(helper["Unavailable"], "unsupported"):
                        check(2, ancestor=True)

    @unittest.skipUnless(sys.platform == "linux", "Linux mount rules")
    def test_linux_checks_mount_type_using_open_directory_mount_id(self):
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        for mount_id, supported in [("41", True), ("42", False), ("43", False)]:
            def read(path, **kwargs):
                if path == "/proc/self/fdinfo/7":
                    return StringIO("pos:\t0\nflags:\t0304000\nmnt_id:\t" + mount_id + "\n")
                self.assertEqual(path, "/proc/self/mountinfo")
                return StringIO("41 1 8:1 / / rw - ext4 /dev/sda1 rw\n"
                                "42 41 0:17 / /network rw shared:1 - nfs4 host:/share rw\n")

            with self.subTest(mount_id=mount_id), patch.dict(helper, {"open": read}):
                if supported:
                    helper["linux_sqlite_mount"](7)
                else:
                    with self.assertRaisesRegex(helper["Unavailable"], "unsupported"):
                        helper["linux_sqlite_mount"](7)

    @unittest.skipUnless(sys.platform == "darwin", "macOS directory rules")
    def test_macos_rejects_group_writable_directory_and_untrusted_acl(self):
        self.index.chmod(0o770)
        try:
            self.assertEqual(self.fetch(), {"status": "unsupported"})
        finally:
            self.index.chmod(0o700)
        acl = ["everyone allow add_file", str(self.index)]
        subprocess.run(["/bin/chmod", "+a", *acl], check=True, capture_output=True)
        try:
            self.assertEqual(self.fetch(), {"status": "unsupported"})
        finally:
            subprocess.run(["/bin/chmod", "-a", *acl], check=True, capture_output=True)
        self.assertEqual(self.ids(), [])

    @unittest.skipUnless(sys.platform == "win32", "Windows directory rules")
    def test_windows_rejects_untrusted_acl(self):
        # Everyone may read and traverse ordinary ancestor directories. Giving
        # it Modify access to the state directory would allow target replacement.
        subprocess.run(["icacls", str(self.index), "/grant", "*S-1-1-0:(M)"], check=True, capture_output=True)
        try:
            self.assertEqual(self.fetch(), {"status": "unsupported"})
        finally:
            subprocess.run(["icacls", str(self.index), "/remove:g", "*S-1-1-0"], check=True, capture_output=True)
        self.assertEqual(self.ids(), [])

    @unittest.skipUnless(sys.platform == "win32", "Windows directory rules")
    def test_windows_rejects_unc_and_mapped_network_drive_before_opening(self):
        helper = {"__name__": "sidebar_fixture"}
        exec(SOURCE, helper)
        self.assertEqual(self.fetch(sqliteHome=r"\\server\share\SQLite"), {"status": "unsupported"})
        self.assertEqual(self.fetch(sqliteHome="", inherited=r"\\server\share"), {"status": "unsupported"})
        with patch.dict(helper, {"drive_type": lambda root: 4}), patch.object(Path, "resolve") as resolve:
            with self.assertRaisesRegex(helper["Unavailable"], "unsupported"):
                helper["sqlite_home"](str(self.home), "Z:\\SQLite")
            resolve.assert_not_called()

    def test_sqlite_lock_is_retryable(self):
        self.insert("ordinary")
        self.writer.commit()
        self.writer.execute("PRAGMA journal_mode = DELETE")
        self.writer.execute("BEGIN EXCLUSIVE")
        try:
            self.assertEqual(self.fetch(), {"status": "unavailable"})
        finally:
            self.writer.rollback()
        self.assertEqual(self.ids(), ["ordinary"])

    def test_partial_schema_and_read_errors(self):
        self.insert("ordinary")
        self.writer.executescript("""
            DROP TABLE project_roots;
            DROP TABLE thread_read_receipts;
            ALTER TABLE threads RENAME TO old_threads;
            CREATE TABLE threads AS SELECT id, name, title, preview, cwd, source, updated_at_ms,
                created_at_ms, recency_at_ms, archived, attached_thread_parent_id, thread_section_id
                FROM old_threads;
            DROP TABLE old_threads;
        """)
        self.assertEqual(self.ids(), ["ordinary"])
        partial = self.fetch()
        self.assertIsNone(partial["receipts"])
        self.assertFalse(partial["projects"])
        self.assertEqual(self.fetch(feature="pinned"), {"available": True})
        for request in [dict(feature="projects", sortKey="position"), dict(projectId="a"),
                        dict(sectionId=PIN, sortKey="section_position")]:
            self.assertEqual(self.fetch(**request), {"status": "unsupported"})
        self.assertEqual(self.fetch(sqliteHome=str(self.home)), {"status": "unavailable"})
        self.assertFalse((self.home / "state_5.sqlite").exists())
        if sys.platform != "win32":
            original = self.path.stat().st_mode
            self.path.chmod(0o666)
            self.assertEqual(self.fetch(), {"status": "unsupported"})
            self.path.chmod(original)
        self.assertEqual(self.ids(), ["ordinary"])

    def test_empty_database_and_first_read_after_wal_writer_closes(self):
        self.insert("ordinary")
        self.writer.commit()
        self.writer.close()
        self.assertFalse(self.path.with_name("state_5.sqlite-wal").exists())
        before = self.path.read_bytes()
        self.assertEqual(self.ids(sqliteHome=""), ["ordinary"])
        self.assertEqual(self.path.read_bytes(), before)
        with sqlite3.connect(self.home / "state_5.sqlite"):
            pass
        empty = self.fetch(sqliteHome=str(self.home))
        self.assertEqual(empty["rows"], [])
        self.assertIsNone(empty["receipts"])
        self.assertEqual(self.fetch(sqliteHome=str(self.home), feature="pinned"), {"available": False})


if __name__ == "__main__":
    unittest.main()
