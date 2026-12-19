"""Filesystem tests for browser-bundled scripts. Run with unittest discover."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zlib

SCRIPTS = Path(__file__).resolve().parents[2] / "src/workspace/scripts"
sys.path.insert(0, str(SCRIPTS))
from upload import trusted_directory, upload


@unittest.skipUnless(sys.platform == "linux", "Linux descriptor operations")
class WorkspaceScripts(unittest.TestCase):
    def setUp(self):
        temporary_root = Path(tempfile.gettempdir())
        self.tmp = tempfile.TemporaryDirectory(dir=temporary_root if not temporary_root.stat().st_mode & 0o022 else Path.cwd())
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.directory = self.root / "attachments"
        self.directory.mkdir(mode=0o700)
        self.sample = self.root / "sample.txt"

    def run_script(self, name, *args, payload=b""):
        return subprocess.run([sys.executable, "-I", str(SCRIPTS / (name + ".py")), *map(str, args)],
                              input=payload, capture_output=True, timeout=5, check=False)

    def read(self, mode="range", offset=0, limit=16, path=None):
        result = self.run_script("read", path or self.sample, mode, offset, limit)
        return result, json.loads(result.stderr)

    def test_probe_and_stdin_eof(self):
        import sqlite3

        result = self.run_script("probe", payload=b"\0\xff")
        self.assertEqual(result.returncode, 0)
        info = json.loads(result.stdout)
        self.assertTrue(info["read"])
        self.assertEqual(info["version"], list(sys.version_info[:3]))
        self.assertEqual(info["sqlite"], sqlite3.sqlite_version)
        self.assertEqual(info["zstd"], shutil.which("zstd", path="/usr/bin:/bin:/usr/local/bin") is not None)
        self.assertEqual(self.run_script("probe", payload=b"bad").returncode, 1)

    def test_probe_without_sqlite_or_zstd_preserves_file_checks(self):
        fixture = """
import io
import shutil
import sys
sys.modules["sqlite3"] = None
shutil.which = lambda *args, **kwargs: None
sys.stdin = io.TextIOWrapper(io.BytesIO(b"\\0\\xff"))
"""
        result = subprocess.run([sys.executable, "-I", "-c", fixture + (SCRIPTS / "probe.py").read_text()],
                                capture_output=True, timeout=5, check=True)
        info = json.loads(result.stdout)
        self.assertTrue(info["read"])
        self.assertIsNone(info["sqlite"])
        self.assertFalse(info["zstd"])

    def test_binary_range_and_empty(self):
        data = b"\0\xff012345\x80"
        self.sample.write_bytes(data)
        for offset, limit in ((0, 4), (2, 2), (2, 16), (0, 0), (10, 5)):
            result, info = self.read(offset=offset, limit=limit)
            expected = data[offset:offset + limit]
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout, expected)
            self.assertEqual(info["size"], len(data))
            self.assertEqual(info["count"], len(expected))
            self.assertEqual(info["crc32"], zlib.crc32(expected))
            self.assertEqual(info["eof"], offset + len(expected) >= len(data))
        self.sample.write_bytes(b"")
        result, info = self.read(mode="complete")
        self.assertEqual(result.stdout, b"")
        self.assertTrue(info["eof"])

    def test_answer_repository_uses_nearest_git_marker(self):
        (self.root / ".git").mkdir()
        checkout = self.directory / "checkout"
        cwd = checkout / "subdir"
        cwd.mkdir(parents=True)
        (checkout / ".git").write_text("gitdir: /elsewhere")
        result, receipt = self.read(mode="repository", limit=0, path=cwd)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(receipt["root"], str(checkout))
        (checkout / ".git").unlink()
        (checkout / ".git").symlink_to(self.root / ".git")
        self.assertEqual(self.read(mode="repository", limit=0, path=cwd)[1]["root"], str(self.root))
        self.assertIsNone(self.read(mode="repository", limit=0, path="/")[1]["root"])

    def test_sparse_bounds_and_stat(self):
        with self.sample.open("wb") as file:
            file.truncate(2 * 1024**3)
        self.assertEqual(self.read(mode="stat")[1]["size"], 2 * 1024**3)
        self.assertEqual(self.read()[0].stdout, b"\0" * 16)
        result, info = self.read(mode="complete")
        self.assertEqual(result.stdout, b"")
        self.assertEqual(info["error"], "too_large")
        self.assertEqual(self.read(limit=10 * 1024**2 + 1)[1]["error"], "invalid")

    def test_missing_special_permission_and_symlink(self):
        self.assertEqual(self.read()[1]["errno"], 2)
        os.mkfifo(self.sample)
        self.assertEqual(self.read()[1]["error"], "not_regular")
        self.assertEqual(self.read(mode="stat")[1]["kind"], "other")
        self.sample.unlink()
        self.sample.symlink_to(self.directory)
        self.assertEqual(self.read(mode="stat")[1]["kind"], "symlink")
        self.assertEqual(self.read()[1]["error"], "not_regular")
        self.assertNotEqual(self.read(path=self.sample / "anything")[0].returncode, 0)
        self.assertEqual(self.read(path=str(self.root) + "/../anything")[1]["error"], "invalid")
        if os.geteuid() != 0:
            self.sample.unlink()
            self.sample.touch(mode=0o000)
            self.assertEqual(self.read()[1]["errno"], 13)

    def test_truncation_while_streaming_fails(self):
        self.sample.write_bytes(b"x" * (2 * 1024**2))
        argv = [sys.executable, "-I", str(SCRIPTS / "read.py"), str(self.sample), "range", "0", str(2 * 1024**2)]
        with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            self.assertEqual(process.stdout.read(1), b"x")
            self.sample.write_bytes(b"")
            _, stderr = process.communicate(timeout=5)
            self.assertEqual(process.returncode, 1)
            self.assertEqual(json.loads(stderr)["error"], "changed")

    def upload(self, payload, size=None, directory=None, filename="../original packet.zip", source="configured"):
        return self.run_script("upload", directory or self.directory, source,
                               len(payload) if size is None else size, filename,
                               payload=payload + zlib.crc32(payload).to_bytes(4, "big"))

    def test_upload_integrity_filename_and_permissions(self):
        payload = b"\xff\0" * 100_000
        result = self.upload(payload)
        self.assertEqual(result.returncode, 0, result.stderr)
        ready, receipt = result.stdout.splitlines()
        self.assertEqual(ready, b"R")
        name = json.loads(receipt)["name"]
        self.assertRegex(name, r"^[0-9a-f]{32}-_original_packet.zip$")
        target = self.directory / name
        self.assertEqual(target.read_bytes(), payload)
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.upload(b"").returncode, 0)

    def test_uploads_directly_into_owner_writable_0755_cwd(self):
        self.directory.chmod(0o755)
        configured = self.upload(b"abc")
        self.assertEqual(configured.returncode, 1)
        self.assertEqual(json.loads(configured.stderr)["error"], "unsafe_directory")
        self.assertEqual(list(self.directory.iterdir()), [])

        result = self.upload(b"abc", source="cwd", filename="file.txt")
        self.assertEqual(result.returncode, 0, result.stderr)
        name = json.loads(result.stdout.splitlines()[1])["name"]
        self.assertRegex(name, r"^[0-9a-f]{32}-file.txt$")
        saved = self.directory / name
        self.assertEqual(list(self.directory.iterdir()), [saved])
        self.assertEqual(saved.read_bytes(), b"abc")
        self.assertEqual(saved.stat().st_mode & 0o777, 0o600)

    def test_rejects_unsafe_working_directories(self):
        for mode in (0o555, 0o775, 0o757):
            with self.subTest(mode=oct(mode)):
                self.directory.chmod(mode)
                result = self.upload(b"data", source="cwd")
                self.assertEqual(result.returncode, 1)
                self.assertEqual(json.loads(result.stderr)["error"], "unsafe_directory")
        self.directory.chmod(0o755)

        ancestor_link = self.root / "alias"
        ancestor_link.symlink_to(self.root)
        target_link = self.root / "link"
        target_link.symlink_to(self.directory)
        for path in (ancestor_link / self.directory.name, target_link):
            result = self.upload(b"data", directory=path, source="cwd")
            self.assertEqual(result.returncode, 1)
        self.root.chmod(0o777)
        result = self.upload(b"data", source="cwd")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stderr)["error"], "unsafe_directory")
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_upload_checks_ancestor_permissions_and_final_owner(self):
        original_fstat = os.fstat

        def directory_owner(path, uid):
            identity = path.stat()

            def fstat(fd):
                info = original_fstat(fd)
                if os.path.samestat(info, identity):
                    return mock.Mock(st_uid=uid, st_mode=info.st_mode)
                return info

            return mock.patch("upload.os.fstat", side_effect=fstat)

        for source, mode in (("configured", 0o700), ("cwd", 0o755)):
            with self.subTest(source=source):
                self.directory.chmod(mode)
                self.root.chmod(0o755)
                with directory_owner(self.root, 65534):
                    fd = trusted_directory(str(self.directory), source)
                    try:
                        self.assertTrue(os.path.samestat(original_fstat(fd), self.directory.stat()))
                    finally:
                        os.close(fd)
                    self.root.chmod(0o777)
                    with self.assertRaisesRegex(ValueError, "unsafe_directory"):
                        trusted_directory(str(self.directory), source)
                    self.root.chmod(0o755)

                for uid in {0, 65534, 1000} - {os.geteuid()}:
                    with self.subTest(uid=uid), directory_owner(self.directory, uid):
                        with self.assertRaisesRegex(ValueError, "unsafe_directory"):
                            trusted_directory(str(self.directory), source)

    def test_unsafe_destination_and_partial_or_wrong_payload(self):
        link = self.root / "link"
        link.symlink_to(self.directory)
        for result in (self.upload(b"", directory=link),
                       self.upload(b"", directory=str(self.directory) + "/../attachments"),
                       self.upload(b"short", size=100), self.upload(b"too long", size=1),
                       self.run_script("upload", self.directory, "configured", 1, "file", payload=b"X\x00\x00\x00\x00")):
            self.assertEqual(result.returncode, 1)
        self.root.chmod(0o777)
        self.assertEqual(json.loads(self.upload(b"").stderr)["error"], "unsafe_directory")
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_cancel_and_collision_preserve_unrelated_files(self):
        existing = self.directory / "exists"
        existing.write_bytes(b"preserve")
        argv = [sys.executable, "-I", str(SCRIPTS / "upload.py"), str(self.directory), "configured", "2", "test"]
        with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            self.assertEqual(process.stdout.readline(), b"R\n")
            process.kill()
            process.communicate(timeout=5)
        fd = trusted_directory(str(self.directory), "configured")
        self.addCleanup(os.close, fd)
        # Even a deliberate exact-name collision must preserve the existing inode.
        with tempfile.TemporaryFile() as payload:
            payload.write(b"\x00\x00\x00\x00")
            payload.seek(0)
            with mock.patch.object(sys, "stdin", type("Input", (), {"buffer": payload})()), mock.patch("builtins.print"):
                with self.assertRaises(FileExistsError):
                    upload(str(self.directory), "configured", fd, 0, "exists")
        self.assertEqual(existing.read_bytes(), b"preserve")
        self.assertEqual(list(self.directory.iterdir()), [existing])

    def test_replacing_destination_during_upload_prevents_publication(self):
        for source, mode in (("configured", 0o700), ("cwd", 0o755)):
            with self.subTest(source=source):
                self.directory.chmod(mode)
                argv = [sys.executable, "-I", str(SCRIPTS / "upload.py"), str(self.directory), source, "3", "file"]
                old_directory = self.directory.with_name("old-" + source)
                with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
                    self.assertEqual(process.stdout.readline(), b"R\n")
                    self.directory.rename(old_directory)
                    self.directory.mkdir(mode=0o700)
                    self.directory.chmod(mode)
                    payload = b"abc"
                    _, stderr = process.communicate(payload + zlib.crc32(payload).to_bytes(4, "big"), timeout=5)
                    self.assertEqual(process.returncode, 1)
                    self.assertEqual(json.loads(stderr)["error"], "directory_changed")
                self.assertEqual(list(self.directory.iterdir()), [])
                self.assertEqual(list(old_directory.iterdir()), [])

    def test_concurrent_uploads_have_distinct_names(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(self.upload, [b"a", b"b", b"c", b"d"]))
        self.assertTrue(all(result.returncode == 0 for result in results))
        self.assertCountEqual([path.read_bytes() for path in self.directory.iterdir()], [b"a", b"b", b"c", b"d"])


if __name__ == "__main__":
    unittest.main()
