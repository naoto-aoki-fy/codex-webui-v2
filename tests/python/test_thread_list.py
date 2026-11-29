"""Exercise the thread-list helper with the same concatenated source sent to App Server."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[2] / "src/history/scripts"
SOURCE = "\n".join((SCRIPTS / name).read_text() for name in ("storage.py", "thread-list.py"))


class ThreadListTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.index = self.home / "index"
        self.index.mkdir()
        self.path = self.index / "state_5.sqlite"
        conn = sqlite3.connect(self.path)
        self.writer = conn
        self.addCleanup(conn.close)
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("""
            CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT NOT NULL,
              updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL, archived INTEGER NOT NULL)
        """)
        conn.executemany("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", [
            (f"thread-{i:02}", "Same title", f"/workspace/{i % 2}", 100, i // 2, int(i >= 83))
            for i in range(85)
        ])
        conn.commit()

    def fetch(self, *, archived=False, cursor=None, sort="updated_at", direction="desc", configured=True, inherited=None):
        request = {"codexHome": str(self.home), "sqliteHome": str(self.index) if configured else "",
                   "archived": archived, "cursor": cursor, "sortKey": sort, "sortDirection": direction}
        env = dict(os.environ)
        env.pop("CODEX_SQLITE_HOME", None)
        if inherited is not None:
            env["CODEX_SQLITE_HOME"] = str(inherited)
        result = subprocess.run([sys.executable, "-I", "-c", SOURCE, json.dumps(request)],
                                env=env, check=True, capture_output=True, text=True)
        return json.loads(result.stdout)

    def test_equal_update_times_and_duplicate_titles_across_pages(self):
        before = {p.name: p.read_bytes() for p in self.index.glob("*.sqlite*") if p.suffix != ".sqlite-shm"}
        cursor = None
        ids = []
        for size, more in [(40, True), (40, True), (3, False)]:
            page = self.fetch(cursor=cursor)
            self.assertEqual(page["more"], more)
            self.assertEqual(len(page["rows"]), size)
            self.assertEqual({row[1] for row in page["rows"]}, {"Same title"})
            ids.extend(row[0] for row in page["rows"])
            last = page["rows"][-1]
            cursor = [last[3], last[0]]
        self.assertEqual(ids, [f"thread-{i:02}" for i in range(82, -1, -1)])
        archive = self.fetch(archived=True, configured=False, inherited=self.index)
        self.assertEqual(archive, {"more": False, "rows": [
            ["thread-84", "Same title", "/workspace/0", 100, 42],
            ["thread-83", "Same title", "/workspace/1", 100, 41],
        ]})
        self.assertEqual({name: (self.index / name).read_bytes() for name in before}, before)

    def test_created_ascending_cursor_and_missing_database(self):
        first = self.fetch(sort="created_at", direction="asc")
        last = first["rows"][-1]
        second = self.fetch(sort="created_at", direction="asc", cursor=[last[4], last[0]])
        self.assertEqual([row[0] for row in first["rows"] + second["rows"]],
                         [f"thread-{i:02}" for i in range(80)])
        self.assertEqual(self.fetch(configured=False), {"status": "unavailable"})
        self.assertFalse((self.home / "state_5.sqlite").exists())

    def test_first_read_after_the_writer_closes_a_wal_database(self):
        self.writer.close()
        self.assertFalse(self.path.with_name("state_5.sqlite-wal").exists())
        before = self.path.read_bytes()
        self.assertEqual(self.fetch()["rows"][0][0], "thread-82")
        self.assertEqual(self.path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
