# benchmarks/_benchutil.py
# ============================================================
# Zero Plus — AI Service benchmarks (shared helpers)
#
# Measurement utilities only. No production code imports this module.
# Latencies are measured with time.perf_counter() (monotonic, high resolution).
# ============================================================

from __future__ import annotations

import ctypes
import ctypes.wintypes
import os
import platform
import statistics
import sys
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence

import numpy as np

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
PROD_MODEL_STORE = AI_SERVICE_ROOT / "models_store"
BENCH_ROOT = AI_SERVICE_ROOT / "benchmarks"
RESULTS_DIR = BENCH_ROOT / "results"


def pct(values: Sequence[float], q: float) -> float:
    if not len(values):
        return float("nan")
    return float(np.percentile(np.asarray(values, dtype=float), q))


def stats(values: Sequence[float], *, unit: str = "ms") -> Dict[str, Any]:
    """Full latency distribution. Never hides outliers (min/max are real)."""
    arr = [float(v) for v in values]
    if not arr:
        return {"n": 0}
    return {
        "n": len(arr),
        "unit": unit,
        "min": round(min(arr), 4),
        "mean": round(statistics.fmean(arr), 4),
        "p50": round(pct(arr, 50), 4),
        "p90": round(pct(arr, 90), 4),
        "p95": round(pct(arr, 95), 4),
        "p99": round(pct(arr, 99), 4),
        "max": round(max(arr), 4),
        "stddev": round(statistics.pstdev(arr), 4) if len(arr) > 1 else 0.0,
    }


class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.wintypes.DWORD),
        ("PageFaultCount", ctypes.wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def process_metrics(pid: Optional[int] = None) -> Dict[str, Any]:
    """
    CPU time and memory of a process on Windows (no psutil dependency).
    Returns {} on non-Windows platforms.
    """
    if platform.system() != "Windows":
        return {}
    pid = pid if pid is not None else os.getpid()
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    k32 = ctypes.windll.kernel32
    psapi = ctypes.windll.psapi
    k32.OpenProcess.restype = ctypes.wintypes.HANDLE
    k32.OpenProcess.argtypes = [ctypes.wintypes.DWORD, ctypes.wintypes.BOOL, ctypes.wintypes.DWORD]
    k32.CloseHandle.argtypes = [ctypes.wintypes.HANDLE]
    h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return {}
    try:
        creation = ctypes.wintypes.FILETIME()
        exit_t = ctypes.wintypes.FILETIME()
        kernel = ctypes.wintypes.FILETIME()
        user = ctypes.wintypes.FILETIME()
        ok = k32.GetProcessTimes(
            h, ctypes.byref(creation), ctypes.byref(exit_t),
            ctypes.byref(kernel), ctypes.byref(user),
        )
        cpu = None
        if ok:
            kt = (kernel.dwHighDateTime << 32 | kernel.dwLowDateTime) / 1e7
            ut = (user.dwHighDateTime << 32 | user.dwLowDateTime) / 1e7
            cpu = round(kt + ut, 3)
        mc = _PROCESS_MEMORY_COUNTERS()
        mc.cb = ctypes.sizeof(mc)
        mem: Dict[str, Any] = {}
        if psapi.GetProcessMemoryInfo(h, ctypes.byref(mc), mc.cb):
            mem = {
                "working_set_mb": round(mc.WorkingSetSize / (1024 * 1024), 2),
                "peak_working_set_mb": round(mc.PeakWorkingSetSize / (1024 * 1024), 2),
                "private_mb": round(mc.PagefileUsage / (1024 * 1024), 2),
            }
        return {"cpu_sec": cpu, **mem}
    finally:
        k32.CloseHandle(h)


def child_pids(parent_pid: int) -> List[int]:
    """
    Direct child process ids of parent_pid (Windows, toolhelp32, no psutil).

    Needed because a virtualenv's python.exe on Windows is a small launcher
    that spawns the real interpreter as a child: measuring the launcher's pid
    reports a ~7 MB process instead of the service.
    Returns [] on other platforms or on failure.
    """
    if platform.system() != "Windows":
        return []
    k32 = ctypes.windll.kernel32
    TH32CS_SNAPPROCESS = 0x2

    class Entry(ctypes.Structure):
        _fields_ = [
            ("dwSize", ctypes.wintypes.DWORD),
            ("cntUsage", ctypes.wintypes.DWORD),
            ("th32ProcessID", ctypes.wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", ctypes.wintypes.DWORD),
            ("cntThreads", ctypes.wintypes.DWORD),
            ("th32ParentProcessID", ctypes.wintypes.DWORD),
            ("pcPriClassBase", ctypes.wintypes.LONG),
            ("dwFlags", ctypes.wintypes.DWORD),
            ("szExeFile", ctypes.wintypes.WCHAR * 260),
        ]

    k32.CreateToolhelp32Snapshot.restype = ctypes.wintypes.HANDLE
    k32.CreateToolhelp32Snapshot.argtypes = [ctypes.wintypes.DWORD, ctypes.wintypes.DWORD]
    k32.Process32FirstW.argtypes = [ctypes.wintypes.HANDLE, ctypes.POINTER(Entry)]
    k32.Process32NextW.argtypes = [ctypes.wintypes.HANDLE, ctypes.POINTER(Entry)]
    k32.CloseHandle.argtypes = [ctypes.wintypes.HANDLE]
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap in (None, ctypes.c_void_p(-1).value):
        return []
    out: List[int] = []
    try:
        e = Entry()
        e.dwSize = ctypes.sizeof(Entry)
        ok = k32.Process32FirstW(snap, ctypes.byref(e))
        while ok:
            if e.th32ParentProcessID == parent_pid and e.th32ProcessID != parent_pid:
                out.append(int(e.th32ProcessID))
            ok = k32.Process32NextW(snap, ctypes.byref(e))
    finally:
        k32.CloseHandle(snap)
    return out


def service_pid(launcher_pid: Optional[int]) -> Optional[int]:
    """
    PID that actually runs the service when started through a venv launcher.
    Picks the first live child named python*.exe, else the launcher itself.
    """
    if launcher_pid is None:
        return None
    for kid in child_pids(launcher_pid):
        m = process_metrics(kid)
        if m.get("working_set_mb") is not None and (m.get("working_set_mb") or 0) > 0:
            return kid
    return launcher_pid


def hardware_summary() -> Dict[str, Any]:
    info: Dict[str, Any] = {
        "platform": platform.platform(),
        "python": sys.version.split()[0],
        "logical_cpu": os.cpu_count(),
    }
    try:
        import multiprocessing

        info["physical_cpu"] = multiprocessing.cpu_count()
    except Exception:
        pass
    return info


def read_env_value(key: str, env_file: Optional[Path] = None) -> str:
    """Read one value from ai-service/.env (or the process env). Never logs it."""
    v = os.environ.get(key)
    if v is not None:
        return v
    env_file = env_file or (AI_SERVICE_ROOT / ".env")
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, val = line.partition("=")
            if k.strip() == key:
                return val.strip()
    except OSError:
        pass
    return ""


def timed(fn, *args, repeats: int = 1, **kwargs) -> List[float]:
    """Call fn repeats times, returning per-call durations in ms."""
    out: List[float] = []
    for _ in range(repeats):
        t = time.perf_counter()
        fn(*args, **kwargs)
        out.append((time.perf_counter() - t) * 1000.0)
    return out


def chunked(values: Sequence[float], size: int) -> Iterable[Sequence[float]]:
    for i in range(0, len(values), size):
        yield values[i : i + size]
