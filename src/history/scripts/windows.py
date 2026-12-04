"""Windows handle, ACL and process lifetime checks for the history helper."""
from contextlib import contextmanager
import ctypes
from ctypes import wintypes as win
from functools import lru_cache
import os
import sys

if sys.platform == "win32":
    import msvcrt

    # Use explicit signatures because handles and pointers are 64-bit.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    security = ctypes.WinDLL("advapi32", use_last_error=True)
    pointer = ctypes.c_void_p
    dword = win.DWORD
    handle = win.HANDLE
    out_pointer = ctypes.POINTER(pointer)
    out_dword = ctypes.POINTER(dword)

    def windows_api(library, name, result, *args):
        function = getattr(library, name)
        function.restype, function.argtypes = result, args
        return function

    create_file = windows_api(kernel, "CreateFileW", handle, win.LPCWSTR, dword, dword,
                              pointer, dword, dword, handle)
    close_handle = windows_api(kernel, "CloseHandle", win.BOOL, handle)
    current_process = windows_api(kernel, "GetCurrentProcess", handle)
    drive_type = windows_api(kernel, "GetDriveTypeW", win.UINT, win.LPCWSTR)
    dos_device = windows_api(kernel, "QueryDosDeviceW", dword, win.LPCWSTR, win.LPWSTR, dword)
    volume_info = windows_api(kernel, "GetVolumeInformationByHandleW", win.BOOL, handle,
                              win.LPWSTR, dword, out_dword, out_dword, out_dword, win.LPWSTR, dword)
    file_info = windows_api(kernel, "GetFileInformationByHandleEx", win.BOOL, handle,
                            ctypes.c_int, pointer, dword)
    local_free = windows_api(kernel, "LocalFree", handle, handle)
    open_token = windows_api(security, "OpenProcessToken", win.BOOL, handle, dword, out_pointer)
    token_info = windows_api(security, "GetTokenInformation", win.BOOL, handle, ctypes.c_int,
                             pointer, dword, out_dword)
    sid_to_string = windows_api(security, "ConvertSidToStringSidW", win.BOOL, pointer, out_pointer)
    get_security = windows_api(security, "GetSecurityInfo", dword, handle, ctypes.c_int, dword,
                               out_pointer, out_pointer, out_pointer, out_pointer, out_pointer)
    get_ace = windows_api(security, "GetAce", win.BOOL, pointer, dword, out_pointer)
    create_job = windows_api(kernel, "CreateJobObjectW", handle, pointer, win.LPCWSTR)
    set_job_info = windows_api(kernel, "SetInformationJobObject", win.BOOL, handle,
                               ctypes.c_int, pointer, dword)
    assign_job = windows_api(kernel, "AssignProcessToJobObject", win.BOOL, handle, handle)

    class FileBasicInfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_int64) for name in ("created", "accessed", "written", "changed")] + [
            ("attributes", dword)]

    class FileIdInfo(ctypes.Structure):
        _fields_ = [("volume", ctypes.c_uint64), ("id", ctypes.c_ubyte * 16)]

    class FileStandardInfo(ctypes.Structure):
        _fields_ = [("allocation", ctypes.c_int64), ("size", ctypes.c_int64), ("links", dword),
                    ("delete_pending", ctypes.c_ubyte), ("directory", ctypes.c_ubyte)]

    class BasicJobLimits(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64), ("flags", dword),
                    ("min_working_set", ctypes.c_size_t), ("max_working_set", ctypes.c_size_t),
                    ("active_process_limit", dword), ("affinity", ctypes.c_size_t),
                    ("priority", dword), ("scheduling", dword)]

    class ExtendedJobLimits(ctypes.Structure):
        _fields_ = [("basic", BasicJobLimits), ("io_counters", ctypes.c_uint64 * 6),
                    ("memory_limits", ctypes.c_size_t * 4)]


def windows_file_info(handle, kind, info):
    value = info()
    if not file_info(handle, kind, ctypes.byref(value), ctypes.sizeof(value)):
        raise ctypes.WinError(ctypes.get_last_error())
    return value


def windows_identity(handle):
    value = windows_file_info(handle, 18, FileIdInfo)  # FileIdInfo
    if not any(value.id):
        raise Unavailable("unsupported")
    return value.volume, bytes(value.id)


def windows_snapshot(fd):
    handle = msvcrt.get_osfhandle(fd)
    basic = windows_file_info(handle, 0, FileBasicInfo)
    standard = windows_file_info(handle, 1, FileStandardInfo)
    return (*windows_identity(handle), standard.size, basic.written, basic.changed)


def sid_string(sid):
    result = pointer()
    if not sid_to_string(sid, ctypes.byref(result)):
        raise Unavailable("unsupported")
    try:
        return ctypes.wstring_at(result)
    finally:
        local_free(result)


@lru_cache(maxsize=1)
def windows_trusted_owners():
    token, length = pointer(), dword()
    if not open_token(current_process(), 0x0008, ctypes.byref(token)):  # TOKEN_QUERY
        raise Unavailable("unsupported")
    try:
        token_info(token, 1, None, 0, ctypes.byref(length))  # TokenUser
        if not length.value:
            raise Unavailable("unsupported")
        data = ctypes.create_string_buffer(length.value)
        if not token_info(token, 1, data, length, ctypes.byref(length)):
            raise Unavailable("unsupported")
        user = sid_string(pointer.from_buffer(data))
        return {user, "S-1-5-18", "S-1-5-32-544",  # SYSTEM and Administrators
                "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"}  # TrustedInstaller
    finally:
        close_handle(token)


def windows_check_acl(handle, *, ancestor):
    owner, acl, descriptor = pointer(), pointer(), pointer()
    # SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
    error = get_security(handle, 1, 5, ctypes.byref(owner), None, ctypes.byref(acl), None,
                         ctypes.byref(descriptor))
    if error:
        raise Unavailable("unsupported")
    try:
        trusted = windows_trusted_owners()
        if not owner or not acl or sid_string(owner) not in trusted:
            raise Unavailable("unsupported")
        # DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_WRITE/ALL and write attributes/EA,
        # plus DELETE_CHILD. Ancestors may allow creation of unrelated entries.
        writes = 0x000D0000 | 0x50000000 | 0x0150
        if not ancestor:
            writes |= 0x0006  # FILE_WRITE_DATA/ADD_FILE, FILE_APPEND_DATA/ADD_SUBDIRECTORY
        ace_count = ctypes.c_ushort.from_address(acl.value + 4).value
        for index in range(ace_count):
            ace = pointer()
            if not get_ace(acl, index, ctypes.byref(ace)):
                raise Unavailable("unsupported")
            kind, flags = (ctypes.c_ubyte * 2).from_address(ace.value)
            if flags & 0x08 or kind == 1:  # INHERIT_ONLY or ACCESS_DENIED
                continue
            # Only ordinary allow ACEs have the fixed mask/SID layout below.
            if kind != 0:
                raise Unavailable("unsupported")
            mask = dword.from_address(ace.value + 4).value
            if mask & writes and sid_string(ace.value + 8) not in trusted:
                raise Unavailable("unsupported")
    finally:
        local_free(descriptor)


def windows_check_drive(root):
    # DRIVE_FIXED and a directly mapped local volume, which excludes UNC,
    # network-mapped drives and SUBST aliases.
    target = ctypes.create_unicode_buffer(32768)
    if (drive_type(root) != 3 or not dos_device(root[:2], target, len(target))
            or not target.value.casefold().startswith("\\device\\harddiskvolume")):
        raise Unavailable("unsupported")


def windows_open(path, *, directory=False, ancestor=False, read_data=False):
    # READ_CONTROL + FILE_READ_ATTRIBUTES, optionally GENERIC_READ.
    access = 0x20080 | (0x80000000 if read_data else 0)
    # Share reads/writes (including the native WAL writer), but prohibit deletion
    # or renaming while this path is in use. Inspect the final component itself.
    handle = create_file(str(path), access, 3, None, 3, 0x02200000, None)
    if handle == pointer(-1).value:
        error = ctypes.get_last_error()
        if error in (2, 3):
            raise FileNotFoundError
        if error in (5, 50):  # Access denied or no support for this operation.
            raise Unavailable("unsupported")
        raise ctypes.WinError(error)
    try:
        attributes = windows_file_info(handle, 0, FileBasicInfo).attributes
        if attributes & 0x400 or bool(attributes & 0x10) != directory:
            raise Unavailable("unsupported")
        if directory and path == path.parent:
            flags = dword()
            if not volume_info(handle, None, 0, None, None, ctypes.byref(flags), None, 0) or not flags.value & 8:
                raise Unavailable("unsupported")  # FILE_PERSISTENT_ACLS
        windows_check_acl(handle, ancestor=ancestor)
        return handle
    except BaseException:
        close_handle(handle)
        raise


@contextmanager
def windows_rollout(path):
    handle = windows_open(path, read_data=True)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        close_handle(handle)
        raise
    with os.fdopen(fd, "rb") as stream:
        yield stream


@lru_cache(maxsize=1)
def windows_decoder_job():
    # The handle is non-inheritable and held for the lifetime of Python. A
    # child starts in the job, so abrupt termination also kills the decoder.
    job = create_job(None, None)
    if not job:
        raise Unavailable("zstd")
    limits = ExtendedJobLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (not set_job_info(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
            or not assign_job(job, current_process())):
        close_handle(job)
        raise Unavailable("zstd")
    return job
