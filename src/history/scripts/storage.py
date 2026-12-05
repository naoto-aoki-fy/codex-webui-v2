"""Read-only access to the pinned Codex storage layout."""
from contextlib import ExitStack, contextmanager
import ctypes
import errno
from functools import lru_cache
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
WINDOWS = sys.platform == "win32"
MACOS = sys.platform == "darwin"
SUPPORTED = sys.platform in ("linux", "darwin", "win32")
if SUPPORTED and not WINDOWS:
    READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    DIRECTORY = READ | os.O_DIRECTORY
STATE_DB = "state_5.sqlite"
HISTORY_DB = "thread_history_1.sqlite"
LINUX_SQLITE_FILESYSTEMS = {
    "ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "bcachefs",
    "tmpfs", "ramfs", "overlay",
}
MAX_BYTES = 64 * 1024**2
MAX_LINE = 16 * 1024**2
cancelled = False


def check_deadline(deadline):
    if cancelled or time.monotonic() > deadline:
        raise Unavailable("limit")


# Keep the Linux search locations in sync with workspace/scripts/probe.py.
@lru_cache(maxsize=1)
def find_zstd():
    if not (WINDOWS or MACOS):
        return shutil.which("zstd", path="/usr/bin:/bin:/usr/local/bin")
    # Search only explicit absolute PATH entries. Windows' shutil.which on
    # older Python can also search the current working directory by default.
    paths = os.environ.get("PATH", "").split(os.pathsep)
    if MACOS:
        paths += ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    for directory in paths:
        candidate = Path(directory.strip('"') if WINDOWS else directory) / ("zstd.exe" if WINDOWS else "zstd")
        if not candidate.is_absolute():
            continue
        if WINDOWS and (not re.fullmatch(r"[A-Za-z]:\\", candidate.anchor) or drive_type(candidate.anchor) != 3):
            continue
        executable = shutil.which(str(candidate))
        if executable:
            return executable
    return None


class Unavailable(Exception):
    pass


def path_parts(path):
    if not isinstance(path, str) or "\0" in path:
        raise Unavailable("source")
    try:
        if len(path.encode()) > 4096:
            raise Unavailable("source")
    except UnicodeEncodeError:
        raise Unavailable("source")
    if WINDOWS:
        # Normalize the local drive form returned by Windows canonicalization.
        # Every component must still be safe with ordinary Win32 path rules.
        if path.startswith("\\\\?\\"):
            path = path[4:]
        match = re.fullmatch(r"([A-Za-z]):[\\/](.*)", path)
        if not match:
            raise Unavailable("source")
        root = match[1].upper() + ":\\"
        if not match[2]:
            return (root,)
        parts = re.split(r"[\\/]", re.sub(r"[\\/]$", "", match[2]))
        for part in parts:
            if (not part or part.endswith((" ", ".")) or re.search(r'[\x00-\x1f<>:"|?*]', part)
                    or re.fullmatch(r"(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])",
                                    part.split(".")[0].rstrip(" "), re.IGNORECASE)):
                raise Unavailable("source")
        return (root, *parts)
    parts = path.split("/")[1:]
    if not path.startswith("/") or any(part in ("", ".", "..") for part in parts):
        raise Unavailable("source")
    return tuple(parts)


def sqlite_home(home, configured):
    selected = configured
    if not selected:
        inherited = os.environ.get("CODEX_SQLITE_HOME")
        if inherited:
            try:
                path_parts(inherited)
            except Unavailable:
                if WINDOWS and inherited.replace("/", "\\").startswith("\\\\"):
                    # A UNC path takes precedence, but is not local.
                    raise Unavailable("unsupported")
                # A relative setting has no reliable command-relative base.
            else:
                selected = inherited
    try:
        path = absolute_path(path_parts(selected or home))
        if WINDOWS:
            windows_check_drive(path.anchor)
        return path_parts(str(path.resolve(strict=True)))
    except (Unavailable, RuntimeError):
        # Python before 3.13 can report a symlink loop as RuntimeError.
        raise Unavailable("unsupported")
    except OSError as error:
        if error.errno in (errno.EACCES, errno.EPERM, errno.ELOOP, errno.ENOTDIR):
            raise Unavailable("unsupported") from error
        raise


def absolute_path(parts):
    return Path(*parts) if WINDOWS else Path("/", *parts)


@contextmanager
def directory(parts, *, private=False, sqlite_storage=False):
    if WINDOWS:
        path = Path(parts[0])
        windows_check_drive(path.anchor)
        with ExitStack() as stack:
            for index, part in enumerate(parts):
                if index:
                    path /= part
                handle = windows_open(path, directory=True, ancestor=index < len(parts) - 1 or not private)
                stack.callback(close_handle, handle)
            yield path, windows_identity(handle)
        return

    check = macos_check if MACOS else linux_sqlite_check if sqlite_storage else None
    fd = os.open("/", DIRECTORY)
    try:
        if check is not None:
            check(fd, ancestor=bool(parts) or not private)
        for index, part in enumerate(parts):
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except OSError as error:
                if ((MACOS or sqlite_storage) and error.errno in (errno.ELOOP, errno.ENOTDIR)
                        or sqlite_storage and isinstance(error, PermissionError)):
                    raise Unavailable("unsupported") from error
                raise
            os.close(fd)
            fd = child
            if check is not None:
                check(fd, ancestor=index < len(parts) - 1 or not private)
        if sqlite_storage and not MACOS:
            linux_sqlite_mount(fd)
        yield fd, fingerprint(os.fstat(fd))[:2]
    finally:
        os.close(fd)


def linux_sqlite_check(fd, *, ancestor):
    value = os.fstat(fd)
    # Trust the owner of a non-group/other-writable ancestor. Only root
    # can own a writable sticky ancestor, and each child is checked in turn.
    sticky_parent = ancestor and value.st_uid == 0 and value.st_mode & stat.S_ISVTX
    if ((not ancestor and value.st_uid not in (0, os.geteuid()))
            or (value.st_mode & 0o022 and not sticky_parent)):
        raise Unavailable("unsupported")


def linux_sqlite_mount(fd):
    try:
        with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
            mount_id = next((line.partition(":")[2].strip() for line in info
                             if line.startswith("mnt_id:")), "")
        if mount_id.isdecimal():
            with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as mounts:
                for line in mounts:
                    fields, separator, filesystem = line.partition(" - ")
                    if separator and fields.partition(" ")[0] == mount_id:
                        if filesystem.partition(" ")[0] in LINUX_SQLITE_FILESYSTEMS:
                            return
                        break
    except OSError as error:
        raise Unavailable("unsupported") from error
    raise Unavailable("unsupported")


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
def open_rollout(parts):
    with directory(parts[:-1], private=True) as (parent, _):
        if WINDOWS:
            with windows_rollout(parent / parts[-1]) as stream:
                yield stream
        else:
            with os.fdopen(os.open(parts[-1], READ, dir_fd=parent), "rb") as stream:
                if MACOS:
                    macos_check(stream.fileno())
                yield stream


def rollout_snapshot(stream):
    fd = stream.fileno()
    return windows_snapshot(fd) if WINDOWS else regular(os.fstat(fd))


@contextmanager
def decompressed(file, size, deadline):
    check_deadline(deadline)
    executable = find_zstd()
    if not executable:
        raise Unavailable("zstd")
    if size > MAX_BYTES:
        raise Unavailable("limit")
    if file.read(4) != b"\x28\xb5\x2f\xfd":
        raise Unavailable("invalid")
    file.seek(0)
    options = {}
    if WINDOWS:
        windows_decoder_job()
    elif not MACOS:
        parent = os.getpid()
        prctl = ctypes.CDLL(None).prctl
        options["preexec_fn"] = lambda: parent_death_signal(parent, prctl)

    try:
        decoder = subprocess.Popen([executable, "-dqc", "-M64MB", "--no-pass-through"], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **options)
    except OSError:
        raise Unavailable("zstd")
    with decoder as process:
        fed = threading.Event()
        expired = threading.Event()

        def feed():
            try:
                with process.stdin as sink:
                    remaining = size
                    while remaining:
                        data = file.read(min(65536, remaining))
                        if not data:
                            return
                        sink.write(data)
                        remaining -= len(data)
                fed.set()
            except OSError:
                pass

        finished = threading.Event()

        def watch():
            while not finished.wait(max(0, min(0.05, deadline - time.monotonic()))):
                if cancelled or time.monotonic() >= deadline:
                    expired.set()
                    process.kill()
                    return

        input_thread = threading.Thread(target=feed, daemon=True)
        watcher = threading.Thread(target=watch, daemon=True)
        try:
            input_thread.start()
            watcher.start()
            yield process.stdout
            if not expired.is_set() and (process.wait(timeout=1) != 0 or not fed.wait(0.3)):
                raise Unavailable("invalid")
        finally:
            finished.set()
            if watcher.ident is not None:
                watcher.join()
            if process.poll() is None:
                process.kill()
            process.wait()
            # After the child exits the pipe writer unblocks.
            if input_thread.ident is not None:
                input_thread.join(timeout=0.3)
            if expired.is_set():
                raise Unavailable("limit")


@contextmanager
def rollout_stream(parts, snapshot, deadline):
    with open_rollout(parts) as file:
        before = rollout_snapshot(file)
        if before != snapshot:
            raise Unavailable("changed")
        if parts[-1].endswith(".zst"):
            with decompressed(file, before[2], deadline) as stream:
                yield stream
        else:
            yield file
        if rollout_snapshot(file) != before:
            raise Unavailable("changed")


def source_stat(parts):
    with open_rollout(parts) as file:
        return rollout_snapshot(file)


def ancestor_path(home, rollout_id, indexed_path, deadline):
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
            with directory(parts) as (parent, _), os.scandir(parent) as entries:
                for entry in entries:
                    check_deadline(deadline)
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


# SQLite uses the resolved filename to find the live WAL. Verify the
# directory and database files around the read.
@contextmanager
def database(parts, name, schema, *, query_timeout=0.35):
    if sqlite3 is None or sqlite3.sqlite_version_info < (3, 22, 0):
        raise Unavailable("unsupported" if WINDOWS or MACOS else "sqlite")
    with directory(parts, private=True, sqlite_storage=True) as (parent, identity), ExitStack() as checked:
        before = database_files(parent, name, checked)
        if "-wal" in before and "-shm" not in before:
            raise Unavailable("sqlite")
        uri = (absolute_path(parts) / name).as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=0.2)
        try:
            # Some Apple Python builds omit this API because extensions
            # cannot be loaded by their bundled SQLite.
            disable_extensions = getattr(conn, "enable_load_extension", None)
            if disable_extensions is not None:
                disable_extensions(False)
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
        try:
            with directory(parts, private=True, sqlite_storage=True) as (current, current_identity):
                if current_identity != identity:
                    raise Unavailable("changed")
                after = database_files(current, name, checked)
        except (FileNotFoundError, Unavailable) as error:
            raise Unavailable("changed") from error
        # SQLite can initialize its WAL coordination files when opening a
        # clean database in WAL mode, even with mode=ro.
        initialized_wal = before.keys() == {""} and after.keys() == {"", "-wal", "-shm"} and before[""] == after[""]
        if before != after and not initialized_wal:
            raise Unavailable("changed")


def database_files(parent, name, checked):
    files = {}
    for suffix in ("", "-wal", "-shm", "-journal"):
        filename = name + suffix
        try:
            if WINDOWS:
                handle = windows_open(parent / filename)
                checked.callback(close_handle, handle)
                files[suffix] = windows_identity(handle)
            elif MACOS:
                try:
                    fd = os.open(filename, READ, dir_fd=parent)
                except OSError as error:
                    if error.errno == errno.ELOOP:
                        raise Unavailable("unsupported")
                    raise
                checked.callback(os.close, fd)
                macos_check(fd)
                value = os.fstat(fd)
                if not stat.S_ISREG(value.st_mode):
                    raise Unavailable("unsupported")
                files[suffix] = fingerprint(value)[:2]
            else:
                value = os.stat(filename, dir_fd=parent, follow_symlinks=False)
                if not stat.S_ISREG(value.st_mode) or value.st_uid != os.geteuid() or value.st_mode & 0o022:
                    raise Unavailable("unsupported")
                files[suffix] = fingerprint(value)[:2]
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
    with database(parts, STATE_DB, STATE_SCHEMA) as conn:
        row = conn.execute("SELECT rollout_path FROM threads WHERE id = ? AND history_mode = 'paginated'",
                           (owner,)).fetchone()
    return row[0] if row else None


def history_index(parts, physical_id, turns):
    positions = {}
    previous = {}
    with database(parts, HISTORY_DB, HISTORY_SCHEMA) as conn:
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
