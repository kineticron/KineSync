"""Windows-only, handle-owned Metro process trees, without PID-based tree kills."""

import contextlib
import ctypes
from ctypes import wintypes
import os
import subprocess
import sys


class BasicLimit(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong),
        ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class ExtendedLimit(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimit),
        ("IoInfo", ctypes.c_ulonglong * 6),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class OwnedJob:
    """An unnamed, non-inherited kernel handle, containing only our new process."""

    def __init__(self):
        if os.name != "nt":
            raise RuntimeError("Windows job objects require Windows")
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.api.CreateJobObjectW.restype = wintypes.HANDLE
        self.api.SetInformationJobObject.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
        ]
        self.api.SetInformationJobObject.restype = wintypes.BOOL
        self.api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.api.AssignProcessToJobObject.restype = wintypes.BOOL
        self.api.CloseHandle.argtypes = [wintypes.HANDLE]
        self.api.CloseHandle.restype = wintypes.BOOL
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimit()
        limits.BasicLimitInformation.LimitFlags = 0x2000  # KILL_ON_JOB_CLOSE, no breakaway.
        if not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise error

    def assign(self, process):
        # Popen retains this exact kernel process handle, so PID reuse is irrelevant.
        if not self.api.AssignProcessToJobObject(self.handle, int(process._handle)):
            raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        if self.handle:
            if not self.api.CloseHandle(self.handle):
                raise ctypes.WinError(ctypes.get_last_error())
            self.handle = None


# Isolated Python cannot load site/customization hooks or user Python environment.
# It cannot execute the payload (or spawn its descendants) before job assignment.
GATE = "import os,subprocess,sys; token=os.read(0,1); sys.exit(99) if token!=b'1' else sys.exit(subprocess.call(sys.argv[1:]))"


@contextlib.contextmanager
def contained_process(args, **kwargs):
    if not args or not os.path.isabs(args[0]):
        raise ValueError("The payload executable must be an absolute path")
    job = OwnedJob()
    process = None
    assigned = False
    try:
        process = subprocess.Popen(
            [sys.executable, "-I", "-S", "-c", GATE, *args],
            stdin=subprocess.PIPE, close_fds=True, **kwargs,
        )
        job.assign(process)
        assigned = True
        process.stdin.write(b"1")
        process.stdin.flush()
        process.stdin.close()
        yield process
    finally:
        # Closing this private job kills only its members, even if the wrapper exited.
        # On assignment failure the gate has not opened and cannot have descendants.
        try:
            job.close()
        finally:
            if process is not None:
                if process.stdin is not None and not process.stdin.closed:
                    process.stdin.close()
                if not assigned and process.poll() is None:
                    process.terminate()
                try:
                    process.wait(timeout=15)
                finally:
                    for stream in (process.stdout, process.stderr):
                        if stream is not None:
                            stream.close()
