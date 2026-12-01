"""File operations for reusable Goal texts on the App Server host."""
import errno
import fcntl
import hashlib
import json
import os
import secrets
import stat
import sys

DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ_LIMIT = 256 * 1024
CHARACTER_LIMIT = 4000


class Rejected(Exception):
    pass


def directory_at(path, create):
    if not path.startswith("/") or any(part in (".", "..") for part in path.split("/")):
        raise Rejected("directory")
    walk_flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", walk_flags)
    try:
        for part in filter(None, path.split("/")):
            try:
                child = os.open(part, walk_flags, dir_fd=directory)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, 0o700, dir_fd=directory)
                except FileExistsError:
                    pass
                child = os.open(part, walk_flags, dir_fd=directory)
            os.close(directory)
            directory = child
        return os.open(".", DIRECTORY_FLAGS, dir_fd=directory)
    finally:
        os.close(directory)


def valid_name(name):
    return (name.endswith(".md") and not any(c in name for c in "/\\")
            and all(ord(c) >= 32 and ord(c) != 127 and not 0xD800 <= ord(c) <= 0xDFFF for c in name))


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def snapshot(directory, name):
    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode):
        raise Rejected("not_regular")
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as source:
        if identity(info) != identity(os.fstat(source.fileno())):
            raise Rejected("changed")
        data = source.read(READ_LIMIT + 1)
        if len(data) > READ_LIMIT:
            raise Rejected("too_large")
        if identity(info) != identity(os.stat(name, dir_fd=directory, follow_symlinks=False)):
            raise Rejected("changed")
    revision = hashlib.sha256(repr(identity(info)).encode("ascii") + data).hexdigest()
    return data, revision, stat.S_IMODE(info.st_mode) & 0o777


def check_revision(directory, name, revision):
    try:
        _, actual, mode = snapshot(directory, name)
    except FileNotFoundError:
        raise Rejected("changed") from None
    if actual != revision:
        raise Rejected("changed")
    return mode


def publish(directory, name, data, revision):
    temporary = ".goal-" + secrets.token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as target:
            target.write(data)
            target.flush()
            if revision is not None:
                os.fchmod(target.fileno(), check_revision(directory, name, revision))
            os.fsync(target.fileno())
        if revision is None:
            os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        else:
            check_revision(directory, name, revision)
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def execute(args):
    action = args["action"]
    if action in ("create", "update"):
        print("R", flush=True)
        data = sys.stdin.buffer.read(4 * CHARACTER_LIMIT + 1)
        if len(data) > 4 * CHARACTER_LIMIT:
            raise Rejected("length")
        text = data.decode("utf-8")
        if not text.strip() or len(text) > CHARACTER_LIMIT:
            raise Rejected("length")
    path = args["directory"] or os.path.join(os.environ.get("HOME", ""), ".local/share/codex-goals")
    name = args.get("name", "")
    if action != "list" and not valid_name(name):
        raise Rejected("name")
    try:
        directory = directory_at(path, action == "create")
    except FileNotFoundError:
        if action == "list":
            return {"names": []}
        raise
    try:
        if action == "list":
            with os.scandir(directory) as entries:
                return {"names": sorted(entry.name for entry in entries
                                        if valid_name(entry.name) and entry.is_file(follow_symlinks=False))}
        if action == "read":
            content, revision, _ = snapshot(directory, name)
            return {"text": content.decode("utf-8"), "revision": revision}
        # Serialize helper writes to this directory, including their revision checks.
        fcntl.flock(directory, fcntl.LOCK_EX)
        if action == "create":
            publish(directory, name, data, None)
        elif action == "update":
            publish(directory, name, data, args["revision"])
        elif action == "delete":
            check_revision(directory, name, args["revision"])
            os.unlink(name, dir_fd=directory)
        else:
            raise Rejected("operation")
        return {}
    finally:
        os.close(directory)


def main():
    try:
        result = execute(json.loads(sys.argv[1]))
    except Rejected as error:
        result = {"error": str(error)}
    except UnicodeError:
        result = {"error": "encoding"}
    except OSError as error:
        result = {"error": {
            errno.EACCES: "permission", errno.EPERM: "permission", errno.EROFS: "permission",
            errno.ENOENT: "missing", errno.EEXIST: "exists", errno.ENAMETOOLONG: "name",
            errno.ELOOP: "not_regular", errno.ENOTDIR: "directory",
        }.get(error.errno, "io")}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
