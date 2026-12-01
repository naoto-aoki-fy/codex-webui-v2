"""Exercise the fixed helper with real files and an isolated server HOME."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HELPER = Path(__file__).resolve().parents[2] / "src/goals/goal-texts.py"


def verify_file_operations(call, home, custom):
    default = home / ".local/share/codex-goals"
    name = "目標.md"
    text = "# 目標\n\n日本語の本文 🎯\n"
    assert call("list") == {"names": []}
    assert not default.exists()
    assert call("create", name=name, text=text) == {}
    assert (default / name).read_bytes() == text.encode("utf-8")
    assert call("create", name=name, text="duplicate") == {"error": "exists"}
    assert call("list", directory=custom) == {"names": []}
    assert not custom.exists()
    assert call("create", directory=custom, name="elsewhere.md", text="Elsewhere") == {}
    assert call("list", directory=custom) == {"names": ["elsewhere.md"]}
    (default / "a.md").write_text("External", encoding="utf-8")
    (default / "nested.md").mkdir()
    (default / "nested.md" / "inside.md").write_text("Nested", encoding="utf-8")
    (default / "skip.txt").touch()
    (default / "link.md").symlink_to(default / name)
    os.mkfifo(default / "fifo.md")
    assert call("list") == {"names": ["a.md", name]}
    for invalid in ("../a.md", "folder/a.md", "folder\\a.md"):
        assert call("read", name=invalid) == {"error": "name"}
    for invalid in ("link.md", "fifo.md", "nested.md"):
        assert call("read", name=invalid) == {"error": "not_regular"}
        assert call("delete", name=invalid, revision="unused") == {"error": "not_regular"}
    assert call("create", name="link.md", text="Overwrite") == {"error": "exists"}
    alias = custom.parent / "alias"
    alias.symlink_to(custom, target_is_directory=True)
    assert call("list", directory=alias) == {"error": "directory"}
    original = call("read", name=name)
    assert original["text"] == text
    (default / name).write_text("外部の変更", encoding="utf-8")
    stale = dict(name=name, revision=original["revision"])
    assert call("update", text="Replacement", **stale) == {"error": "changed"}
    assert call("delete", **stale) == {"error": "changed"}
    latest = call("read", name=name)
    assert latest["text"] == "外部の変更"
    current = dict(name=name, revision=latest["revision"])
    assert call("update", text="a" * 4001, **current) == {"error": "length"}
    with (default / name).open("rb") as old:
        assert call("update", text="🎯" * 4000, **current) == {}
        assert old.read().decode() == "外部の変更"
    latest = call("read", name=name)
    assert latest["text"] == "🎯" * 4000
    assert call("delete", name=name, revision=latest["revision"]) == {}
    assert call("list") == {"names": ["a.md"]}
    assert not list(default.glob(".goal-*"))


class GoalTexts(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.custom = self.home / "custom"

    def call(self, action, directory="", text=None, **params):
        result = subprocess.run([sys.executable, "-I", str(HELPER),
                                 json.dumps(dict(action=action, directory=str(directory), **params))],
                                input=None if text is None else text.encode("utf-8"),
                                env={**os.environ, "HOME": str(self.home)}, capture_output=True, check=True, timeout=8)
        self.assertEqual(result.stderr, b"")
        output = result.stdout
        if text is not None:
            self.assertTrue(output.startswith(b"R\n"))
            output = output[2:]
        return json.loads(output)

    def test_crud_with_server_home_and_external_changes(self):
        verify_file_operations(self.call, self.home, self.custom)

    @unittest.skipIf(os.geteuid() == 0, "Permission check requires an unprivileged user")
    def test_permission_failure_preserves_existing_text(self):
        self.assertEqual(self.call("create", self.custom, name="goal.md", text="First"), {})
        latest = self.call("read", self.custom, name="goal.md")
        self.custom.chmod(0o500)
        self.addCleanup(self.custom.chmod, 0o700)
        self.assertEqual(self.call("update", self.custom, name="goal.md", revision=latest["revision"], text="Second"),
                         {"error": "permission"})
        self.assertEqual(self.call("delete", self.custom, name="goal.md", revision=latest["revision"]),
                         {"error": "permission"})
        self.assertEqual(self.call("read", self.custom, name="goal.md"), latest)

    def test_concurrent_helper_writes(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            def save(action, args):
                return list(pool.map(lambda text: self.call(action, self.custom, name="goal.md", text=text, **args),
                                     ("First", "Second")))

            self.assertCountEqual(save("create", {}), [{}, {"error": "exists"}])
            latest = self.call("read", self.custom, name="goal.md")
            self.assertCountEqual(save("update", {"revision": latest["revision"]}), [{}, {"error": "changed"}])
