import json
import os
import re
import secrets
import stat
import sys
import zlib

LIMIT = 10 * 1024 * 1024


def trusted_directory(path, source):
    parts = path.split("/")[1:]
    if not path.startswith("/") or not parts or any(p in ("", ".", "..") for p in parts):
        raise ValueError("invalid")
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_PATH
    fd = os.open("/", flags)
    try:
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
                raise ValueError("unsafe_directory")
        allowed_modes = (0o700, 0o755) if source == "cwd" else (0o700,)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) not in allowed_modes:
            raise ValueError("unsafe_directory")
        return fd
    except BaseException:
        os.close(fd)
        raise


def upload(path, source, directory, size, name):
    # An unnamed inode disappears on process exit, even after abrupt termination.
    with os.fdopen(os.open(".", os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=directory), "wb") as target:
        os.fchmod(target.fileno(), 0o600)
        print("R", flush=True)
        remaining, checksum = size, 0
        while remaining:
            chunk = sys.stdin.buffer.read(min(65536, remaining))
            if not chunk:
                raise ValueError("length")
            target.write(chunk)
            checksum = zlib.crc32(chunk, checksum)
            remaining -= len(chunk)
        trailer = sys.stdin.buffer.read(4)
        if len(trailer) != 4 or sys.stdin.buffer.read(1):
            raise ValueError("length")
        if int.from_bytes(trailer, "big") != checksum:
            raise ValueError("checksum")
        target.flush()
        os.fsync(target.fileno())
        # Recheck the visible destination after streaming, but publish through
        # the original descriptor so a replacement cannot redirect the write.
        visible = trusted_directory(path, source)
        try:
            if not os.path.samestat(os.fstat(directory), os.fstat(visible)):
                raise ValueError("directory_changed")
        finally:
            os.close(visible)
        proc = os.open("/proc/self/fd", os.O_DIRECTORY | os.O_PATH)
        try:
            # linkat follows only the kernel's descriptor link and never replaces a destination.
            os.link(str(target.fileno()), name, src_dir_fd=proc, dst_dir_fd=directory, follow_symlinks=True)
        finally:
            os.close(proc)
    print(json.dumps(dict(name=name, size=size, crc32=checksum)), flush=True)


def main():
    path, source, raw_size, original = sys.argv[1:]
    size = int(raw_size)
    if source not in ("cwd", "configured") or not 0 <= size <= LIMIT:
        raise ValueError("invalid")
    safe = re.sub(r"[^a-zA-Z0-9._-]", "_", original[-100:]).strip(".") or "attachment"
    name = secrets.token_hex(16) + "-" + safe
    directory = trusted_directory(path, source)
    try:
        upload(path, source, directory, size, name)
    finally:
        os.close(directory)


if __name__ == "__main__":
    try:
        main()
    except OSError as error:
        print(json.dumps({"error": "io", "errno": error.errno}), file=sys.stderr)
        sys.exit(1)
    except ValueError as error:
        print(json.dumps({"error": error.args[0]}), file=sys.stderr)
        sys.exit(1)
