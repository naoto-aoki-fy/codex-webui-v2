"""macOS filesystem checks for the history helper."""
import ctypes
import errno
from functools import lru_cache
import os


@lru_cache(maxsize=1)
def macos_api():
    lib = ctypes.CDLL(None, use_errno=True)
    # Intel macOS keeps two statfs ABIs, while Apple Silicon only has inode64.
    statfs = getattr(lib, "fstatfs$INODE64", None) or lib.fstatfs
    statfs.argtypes = [ctypes.c_int, ctypes.POINTER(MacosStatfs)]
    lib.acl_get_fd.argtypes = [ctypes.c_int]
    lib.acl_get_fd.restype = ctypes.c_void_p
    lib.acl_get_entry.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
    lib.acl_get_tag_type.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]
    lib.acl_get_permset_mask_np.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint64)]
    lib.acl_free.argtypes = [ctypes.c_void_p]
    return lib, statfs


class MacosStatfs(ctypes.Structure):
    _fields_ = [("bsize", ctypes.c_uint32), ("iosize", ctypes.c_int32),
                ("counts", ctypes.c_uint64 * 5), ("fsid", ctypes.c_int32 * 2),
                ("owner", ctypes.c_uint32), ("type", ctypes.c_uint32),
                ("flags", ctypes.c_uint32), ("subtype", ctypes.c_uint32),
                ("names", ctypes.c_char * (16 + 2 * 1024)), ("reserved", ctypes.c_uint32 * 8)]


def macos_check(fd, *, ancestor=False):
    value = os.fstat(fd)
    # A sticky system directory only lets its owner or the child's owner
    # replace a name. Each child will also be checked before it is used.
    sticky_parent = ancestor and value.st_mode & 0o1000
    if value.st_uid not in (0, os.geteuid()) or (value.st_mode & 0o022 and not sticky_parent):
        raise Unavailable("unsupported")

    lib, statfs = macos_api()
    info = MacosStatfs()
    if statfs(fd, ctypes.byref(info)) != 0:
        raise OSError(ctypes.get_errno(), "fstatfs")
    if not info.flags & 0x1000 or info.flags & 0x00200000:  # MNT_LOCAL, MNT_IGNORE_OWNERSHIP
        raise Unavailable("unsupported")

    # Extended ACLs can grant rights not represented in the mode bits.
    acl = lib.acl_get_fd(fd)
    if not acl:
        if ctypes.get_errno() != errno.ENOENT:
            raise Unavailable("unsupported")
        return
    try:
        entry, tag, permissions = ctypes.c_void_p(), ctypes.c_int(), ctypes.c_uint64()
        # Read/list, execute/search, read attributes, read extended attributes,
        # read security and synchronize are safe to grant to other principals.
        read_only = (1 << 1) | (1 << 3) | (1 << 7) | (1 << 9) | (1 << 11) | (1 << 20)
        entry_id = 0  # ACL_FIRST_ENTRY
        while True:
            result = lib.acl_get_entry(acl, entry_id, ctypes.byref(entry))
            if result != 0:
                if ctypes.get_errno() != errno.EINVAL:  # No more entries.
                    raise Unavailable("unsupported")
                break
            if lib.acl_get_tag_type(entry, ctypes.byref(tag)) != 0:
                raise Unavailable("unsupported")
            if tag.value != 2:  # ACL_EXTENDED_DENY
                if (tag.value != 1 or lib.acl_get_permset_mask_np(entry, ctypes.byref(permissions)) != 0
                        or permissions.value & ~read_only):
                    raise Unavailable("unsupported")
            entry_id = -1  # ACL_NEXT_ENTRY
    finally:
        lib.acl_free(acl)
