"""Linux read-only access to the pinned Codex storage layout."""
from contextlib import contextmanager
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
import threading

try:
    import sqlite3
except ImportError:
    sqlite3 = None

UUID = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
FILENAME = re.compile(r"rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(" + UUID +
                      r")(?:_(" + UUID + r"))?\.jsonl(?:\.zst)?")
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
DIRECTORY = READ | os.O_DIRECTORY
MAX_BYTES = 64 * 1024**2
MAX_LINE = 16 * 1024**2
# Keep the search locations in sync with workspace/scripts/probe.py.
ZSTD = shutil.which("zstd", path="/usr/bin:/bin:/usr/local/bin")


class Unavailable(Exception):
    pass


def path_parts(path):
    if (not isinstance(path, str) or len(path.encode()) > 4096 or not path.startswith("/")
            or any(part in ("", ".", "..") for part in path.split("/")[1:])):
        raise Unavailable("source")
    return tuple(path.split("/")[1:])


def sqlite_home(home, configured):
    configured = configured or os.environ.get("CODEX_SQLITE_HOME")
    try:
        return path_parts(configured) if configured else home
    except Unavailable:
        # Relative settings cannot be resolved safely by a standalone command.
        return home


@contextmanager
def directory(parts):
    fd = os.open("/", DIRECTORY)
    try:
        for part in parts:
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def fingerprint(value):
    return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)


def regular(value):
    if not stat.S_ISREG(value.st_mode):
        raise Unavailable("source")
    return fingerprint(value)


def rollout_ids(home, parts, mode):
    rest = parts[len(home):]
    if parts[:len(home)] != home or not (
        (len(rest) == 2 and rest[0] == "archived_sessions")
        or (len(rest) == 5 and rest[0] == "sessions"
            and re.fullmatch(r"\d{4}/\d{2}/\d{2}", "/".join(rest[1:4])))
    ):
        raise Unavailable("source")
    match = FILENAME.fullmatch(parts[-1])
    if match:
        return match[1], match[2] or match[1]
    if mode == "legacy" and parts[-1].startswith("rollout-") and parts[-1].endswith((".jsonl", ".jsonl.zst")):
        return None, None
    raise Unavailable("source")


def parent_death_signal(parent, prctl):
    # The native process group owns normal cancellation. This also covers an
    # abrupt Python death before its cleanup runs.
    if prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
        os._exit(1)


@contextmanager
def rollout_stream(parts, snapshot):
    with directory(parts[:-1]) as fd:
        with os.fdopen(os.open(parts[-1], READ, dir_fd=fd), "rb") as file:
            before = regular(os.fstat(file.fileno()))
            if before != snapshot:
                raise Unavailable("changed")
            if not parts[-1].endswith(".zst"):
                yield file
            else:
                if not ZSTD:
                    raise Unavailable("zstd")
                if before[2] > MAX_BYTES:
                    raise Unavailable("limit")
                if os.pread(file.fileno(), 4, 0) != b"\x28\xb5\x2f\xfd":
                    raise Unavailable("invalid")
                parent = os.getpid()
                prctl = ctypes.CDLL(None).prctl
                with subprocess.Popen(
                    [ZSTD, "-dqc", "-M64MB", "--no-pass-through"], stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    preexec_fn=lambda: parent_death_signal(parent, prctl),
                ) as process:
                    # Feed only the bytes in the original descriptor snapshot,
                    # even if another process appends to the file while decoding.
                    fed = threading.Event()

                    def feed():
                        try:
                            with process.stdin as sink:
                                remaining = before[2]
                                while remaining:
                                    data = file.read(min(65536, remaining))
                                    if not data:
                                        return
                                    sink.write(data)
                                    remaining -= len(data)
                            fed.set()
                        except OSError:
                            pass

                    input_thread = threading.Thread(target=feed, daemon=True)
                    input_thread.start()
                    try:
                        yield process.stdout
                        if process.wait(timeout=1) != 0 or not fed.wait(0.3):
                            raise Unavailable("invalid")
                    finally:
                        if process.poll() is None:
                            process.kill()
                        process.wait()
                        input_thread.join(timeout=0.3)
            if regular(os.fstat(file.fileno())) != before:
                raise Unavailable("changed")


def source_stat(parts):
    with directory(parts[:-1]) as fd:
        return regular(os.stat(parts[-1], dir_fd=fd, follow_symlinks=False))


def ancestor_path(home, rollout_id, indexed_path):
    # State maps logical owners to the current path. Prefer it only when it
    # still names the requested immutable physical rollout.
    if indexed_path:
        try:
            parts = path_parts(indexed_path)
            if rollout_ids(home, parts, "paginated")[1] == rollout_id:
                for candidate in representations(parts):
                    try:
                        source_stat(candidate)
                        return candidate
                    except FileNotFoundError:
                        continue
        except (OSError, Unavailable):
            pass
    remaining = 20000
    matches = set()

    def scan(parts, depth=0):
        nonlocal remaining
        try:
            with directory(parts) as fd, os.scandir(fd) as entries:
                for entry in entries:
                    remaining -= 1
                    if remaining < 0:
                        raise Unavailable("limit")
                    if depth:
                        if re.fullmatch(r"\d{4}" if depth == 3 else r"\d{2}", entry.name) and entry.is_dir(follow_symlinks=False):
                            scan(parts + (entry.name,), depth - 1)
                    else:
                        match = FILENAME.fullmatch(entry.name)
                        if match and (match[2] or match[1]) == rollout_id and entry.is_file(follow_symlinks=False):
                            name = entry.name[:-4] if entry.name.endswith(".zst") else entry.name
                            matches.add(parts + (name,))
        except FileNotFoundError:
            pass

    # Search only the known Codex archive and session layouts and open only
    # files whose canonical name matches the physical lineage reference.
    scan(home + ("archived_sessions",))
    scan(home + ("sessions",), 3)
    if not matches:
        raise FileNotFoundError
    if len(matches) != 1:
        raise Unavailable("lineage")
    for candidate in representations(matches.pop()):
        try:
            source_stat(candidate)
            return candidate
        except FileNotFoundError:
            continue
    raise FileNotFoundError


def representations(parts):
    name = parts[-1]
    plain = name[:-4] if name.endswith(".zst") else name
    return (parts[:-1] + (plain,), parts[:-1] + (plain + ".zst",))


# SQLite must open the actual filename to see the corresponding live WAL.
# Pin the parent directory and reject symlinks for the fixed database/sidecars.
@contextmanager
def database(parts, name, schema, *, query_timeout=0.35):
    if sqlite3 is None:
        raise Unavailable("sqlite")
    with directory(parts) as fd:
        parent = os.fstat(fd)
        if parent.st_uid != os.geteuid() or parent.st_mode & 0o022:
            raise Unavailable("sqlite")
        before = _database_files(fd, name)
        if "-wal" in before and "-shm" not in before:
            raise Unavailable("sqlite")
        uri = Path(f"/proc/self/fd/{fd}/{name}").as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=0.2)
        try:
            conn.enable_load_extension(False)
            conn.execute("PRAGMA query_only = ON")
            conn.execute("PRAGMA trusted_schema = OFF")
            if query_timeout is not None:
                deadline = time.monotonic() + query_timeout
                conn.set_progress_handler(lambda: time.monotonic() > deadline, 500)
            conn.execute("BEGIN")
            for table, columns in schema.items():
                # Table names are fixed constants below.
                info = conn.execute("SELECT type FROM sqlite_master WHERE name = ?", (table,)).fetchone()
                if info != ("table",) or not columns <= {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}:
                    raise Unavailable("sqlite")
            yield conn
        finally:
            conn.close()
        after = _database_files(fd, name)
        # SQLite can initialize its WAL coordination files when opening a
        # clean database in WAL mode, even with mode=ro.
        initialized_wal = before.keys() == {""} and after.keys() == {"", "-wal", "-shm"} and before[""] == after[""]
        if before != after and not initialized_wal:
            raise Unavailable("changed")


def _database_files(fd, name):
    files = {}
    for suffix in ("", "-wal", "-shm", "-journal"):
        try:
            value = os.stat(name + suffix, dir_fd=fd, follow_symlinks=False)
            if value.st_uid != os.geteuid() or value.st_mode & 0o022:
                raise Unavailable("sqlite")
            files[suffix] = regular(value)[:2]
        except FileNotFoundError:
            if not suffix:
                raise
    return files


STATE_SCHEMA = {"threads": {"id", "rollout_path", "history_mode"}}
HISTORY_SCHEMA = {
    "thread_turns": {"thread_id", "turn_id", "status", "rollout_ordinal",
                     "rollout_byte_offset", "rollout_end_ordinal", "rollout_end_byte_offset"},
    "thread_history_projection_state": {"thread_id", "next_rollout_byte_offset", "next_rollout_ordinal"},
}


def state_path(parts, owner):
    with database(parts, "state_5.sqlite", STATE_SCHEMA) as conn:
        row = conn.execute("SELECT rollout_path FROM threads WHERE id = ? AND history_mode = 'paginated'",
                           (owner,)).fetchone()
    return row[0] if row else None


def history_index(parts, physical_id, turns):
    positions = {}
    previous = {}
    with database(parts, "thread_history_1.sqlite", HISTORY_SCHEMA) as conn:
        projection = conn.execute("""
            SELECT next_rollout_byte_offset, next_rollout_ordinal
            FROM thread_history_projection_state WHERE thread_id = ?
        """, (physical_id,)).fetchone()
        for turn in turns:
            rows = conn.execute("""
                SELECT rollout_byte_offset, rollout_ordinal, rollout_end_byte_offset, rollout_end_ordinal
                FROM thread_turns WHERE thread_id = ? AND turn_id = ? AND status = 'completed' LIMIT 2
            """, (physical_id, turn)).fetchall()
            if len(rows) == 1 and all(type(value) is int for value in rows[0]):
                positions[turn] = rows[0]
                prior = conn.execute("""
                    SELECT rollout_end_byte_offset, rollout_end_ordinal FROM thread_turns
                    WHERE thread_id = ? AND rollout_ordinal < ?
                    ORDER BY rollout_ordinal DESC LIMIT 1
                """, (physical_id, rows[0][1])).fetchone()
                if prior is not None and all(type(value) is int for value in prior):
                    previous[turn] = (prior[0], prior[1] + 1)
    return projection, positions, previous


def optional_db(read, *args):
    try:
        return read(*args)
    except (OSError, Unavailable) + ((sqlite3.Error,) if sqlite3 else ()):
        return None
