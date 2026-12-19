import json
import os
import stat
import sys
import zlib

LIMIT = 10 * 1024 * 1024


def metadata(info):
    kind = ("file" if stat.S_ISREG(info.st_mode) else "directory" if stat.S_ISDIR(info.st_mode)
            else "symlink" if stat.S_ISLNK(info.st_mode) else "other")
    return dict(kind=kind, size=info.st_size, modifiedMs=info.st_mtime_ns // 1_000_000)


def report(value):
    print(json.dumps(value), file=sys.stderr, flush=True)


def read(parent, name, offset, limit, complete):
    # O_PATH opens the inode without invoking a device, pipe or socket open.
    handle = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
    try:
        before = os.fstat(handle)
        meta = metadata(before)
        if meta["kind"] != "file":
            raise ValueError("not_regular")
        if complete and before.st_size > limit:
            raise ValueError("too_large")
        with open("/proc/self/fd/" + str(handle), "rb", buffering=0) as source:
            source.seek(offset)
            remaining = min(limit, max(0, before.st_size - offset))
            count, checksum = 0, 0
            while remaining:
                chunk = source.read(min(65536, remaining))
                if not chunk:
                    raise ValueError("changed")
                sys.stdout.buffer.write(chunk)
                count += len(chunk)
                checksum = zlib.crc32(chunk, checksum)
                remaining -= len(chunk)
            after = os.fstat(source.fileno())
            if (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
                    before.st_size, before.st_mtime_ns, before.st_ctime_ns):
                raise ValueError("changed")
        sys.stdout.buffer.flush()
        report(dict(meta, count=count, crc32=checksum, eof=offset + count >= before.st_size))
    finally:
        os.close(handle)


def repository_root(parts, flags):
    nearest = None
    parent = os.open("/", flags)
    try:
        for depth in range(len(parts) + 1):
            if depth:
                child = os.open(parts[depth - 1], flags, dir_fd=parent)
                os.close(parent)
                parent = child
            try:
                marker = os.stat(".git", dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(marker.st_mode) or stat.S_ISREG(marker.st_mode):
                nearest = "/" + "/".join(parts[:depth])
        report({"root": nearest})
    finally:
        os.close(parent)


def main():
    path, mode, offset, limit = sys.argv[1:]
    offset, limit = int(offset), int(limit)
    if not 0 <= offset <= 2**53 - 1 or not 0 <= limit <= LIMIT or mode not in ("stat", "range", "complete", "repository"):
        raise ValueError("invalid")
    parts = [] if path == "/" and mode == "repository" else path.split("/")[1:]
    if not path.startswith("/") or any(p in ("", ".", "..") for p in parts):
        raise ValueError("invalid")
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    if mode == "repository":
        repository_root(parts, flags)
        return
    parent = os.open("/", flags)
    try:
        for part in parts[:-1]:
            child = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        if mode == "stat":
            report(metadata(os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)))
        else:
            read(parent, parts[-1], offset, limit, mode == "complete")
    finally:
        os.close(parent)


try:
    main()
except OSError as error:
    report({"error": "io", "errno": error.errno})
    sys.exit(1)
except ValueError as error:
    report({"error": str(error) if error.args[0] in ("invalid", "not_regular", "too_large", "changed") else "invalid"})
    sys.exit(1)
