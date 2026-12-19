#!/usr/bin/env python3
"""mem0 常驻服务：把「每次查询起一个进程」改成「加载一次、长期驻留」。

背景：实测 import mem0 2.2s + Memory 初始化 3.8s，而预热后单次查询只要 30-260ms。
每轮召回都付一次冷启动是延迟的主要来源。本服务由 Pi 扩展按需拉起，生命周期与父进程绑定。

协议（stdio JSONL，不开端口）：
  请求：{"id": 1, "cmd": "status|search|add|delete|list|shutdown", ...}
  响应：{"id": 1, "ok": true, ...}
  就绪：{"event": "ready", "protocol": 1, "pid": ..., "initMs": ...}
  致命：{"event": "error", "error": "..."}，随后退出

约束：
- 嵌入式 Qdrant 同一数据目录只允许一个实例。本进程是唯一打开者；扩展侧在 us 活着时
  不得再走 CLI 冷启动（Node 客户端负责先停服务再降级）。
- 单线程 FIFO。add 内部的 LLM 抽取可能占用数秒，期间的 search 会排队；这是当前
  设计的已知代价，换来的是 Qdrant 绝不并发。
- stdout 只用于协议。mem0/第三方库可能 print，因此启动时 dup 出协议 fd，再把 fd 1
  重定向到 stderr，避免污染 JSONL。
"""
import importlib.util
import json
import os
import sys
import time
import traceback

PROTOCOL = 1
HERE = os.path.dirname(os.path.abspath(__file__))


def _open_protocol():
    """在导入 mem0 之前锁定干净的 stdout，其余输出全部改道 stderr。"""
    proto = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1, newline="\n")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    try:
        sys.stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass
    return proto


PROTO = _open_protocol()


def respond(obj):
    PROTO.write(json.dumps(obj, ensure_ascii=False) + "\n")
    PROTO.flush()


def rss_mb():
    """常驻内存（MB），仅用于状态观测；取不到时返回 None。"""
    try:
        import ctypes
        from ctypes import wintypes

        class PMC(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        kernel32 = ctypes.windll.kernel32
        psapi = ctypes.windll.psapi
        # 不声明 argtypes 时 64 位 HANDLE 会被当成 int 截断/溢出。
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PMC), wintypes.DWORD]
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        pmc = PMC()
        pmc.cb = ctypes.sizeof(PMC)
        if psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
            return round(pmc.WorkingSetSize / 1048576, 1)
    except Exception:
        pass
    try:
        with open("/proc/self/status", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return round(int(line.split()[1]) / 1024, 1)
    except Exception:
        pass
    return None


def load_cli():
    """复用 mem0-cli.py 的配置/命令实现，避免两份逻辑漂移。"""
    spec = importlib.util.spec_from_file_location("mem0cli", os.path.join(HERE, "mem0-cli.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main():
    started = time.time()
    try:
        cli = load_cli()
        cfg = cli.load_cfg()
        memory = cli.get_memory(cfg)
        uid = cli.user_id(cfg)
        # 首次 search 含 embedding 模型 warmup（实测 ~0.26s），放在就绪前做掉，
        # 让用户的第一条消息不承担这段抖动。失败不阻断就绪。
        try:
            memory.search("用户偏好", filters={"user_id": uid}, limit=1)
        except Exception:
            pass
    except BaseException as e:  # 初始化失败：明确报错，让扩展降级到 CLI
        try:
            err = cli_safe(cli, e)
        except Exception:  # cli 尚未绑定（load_cli 失败）
            err = f"{type(e).__name__}: {str(e)[:200]}"
        respond({"event": "error", "error": err})
        return 1

    respond({"event": "ready", "protocol": PROTOCOL, "pid": os.getpid(),
             "initMs": round((time.time() - started) * 1000), "rssMb": rss_mb()})

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            respond({"ok": False, "error": "invalid json"})
            continue
        rid = req.get("id")
        cmd = req.get("cmd")
        try:
            if cmd == "status":
                out = cli.cmd_status(cfg)
            elif cmd == "search":
                out = cli.cmd_search(cfg, str(req.get("query") or ""),
                                     int(req.get("limit") or 5), also=req.get("also") or [],
                                     memory=memory)
            elif cmd == "add":
                out = cli.cmd_add(cfg, str(req.get("content") or ""), memory=memory)
            elif cmd == "delete":
                out = cli.cmd_delete(cfg, str(req.get("id") or ""), memory=memory)
            elif cmd == "list":
                out = cli.cmd_list(cfg, memory=memory)
            elif cmd == "shutdown":
                respond({"id": rid, "ok": True})
                break
            else:
                out = {"ok": False, "error": f"unknown cmd: {cmd}"}
        except BaseException as e:
            out = {"ok": False, "error": cli_safe(cli, e)}
        if rid is not None:
            out["id"] = rid
        respond(out)
    return 0


def cli_safe(cli, e):
    try:
        return cli.safe_error(f"{type(e).__name__}: {e}", 300)
    except Exception:
        return f"{type(e).__name__}: {str(e)[:200]}"


if __name__ == "__main__":
    code = 0
    try:
        code = main()
    except KeyboardInterrupt:
        code = 0
    except BaseException:
        respond({"event": "error", "error": traceback.format_exc(limit=2)[-400:]})
        code = 1
    sys.exit(code)
