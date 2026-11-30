import json
import os
import sys

try:
    import sqlite3
    sqlite = sqlite3.sqlite_version
except (ImportError, OSError):
    sqlite = None

try:
    import shutil
    # Match the fixed search locations in history/scripts/storage.py.
    zstd = shutil.which("zstd", path="/usr/bin:/bin:/usr/local/bin") is not None
except (ImportError, OSError):
    zstd = None

# Opening through /proc/self/fd keeps validation and reads on the same inode.
linux = sys.platform == "linux"
read = (linux and sys.version_info >= (3, 8) and hasattr(os, "O_PATH")
        and hasattr(os, "O_NOFOLLOW") and os.path.isdir("/proc/self/fd"))
upload = (read and hasattr(os, "O_TMPFILE") and os.link in os.supports_dir_fd
          and os.link in os.supports_follow_symlinks)
print(json.dumps({"version": list(sys.version_info[:3]), "platform": sys.platform,
                  "read": read, "upload": upload, "sqlite": sqlite, "zstd": zstd}), flush=True)
# Exercise streaming stdin and explicit EOF as part of the session probe.
if sys.stdin.buffer.read(2) != b"\x00\xff" or sys.stdin.buffer.read(1):
    sys.exit(1)
