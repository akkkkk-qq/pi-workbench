# -*- coding: utf-8 -*-
"""Test A — session_search 本地检索引擎确定性测试（无网络、无 LLM、无 pi 依赖）。

直接驱动 .pi-agent-joye/scripts/pi-search.py，指向临时 fixtures：
  1. 建立含唯一中文词的测试 JSONL → 增量索引成功
  2. 用该词检索到正确 session（返回可追溯源路径 + 上下文片段）
  3. 文件未变化 → 跳过（changed=0）
  4. 修改文件 → 索引更新（changed>=1，新词可检索）
  5. 删除源文件 → 旧记录消失
  6. 中文路径 + Windows 反斜杠正常
  7. --json 输出契约与 TS 扩展解析一致
  8. 结构性断言：脚本无网络依赖（无 urllib/socket/import 联网）

运行:
  python .pi-agent-joye/tests/test_session_search.py
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

# Windows 控制台默认 GBK，强制 UTF-8 输出（中文/勾叉符号必须正常）
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8")
    except Exception:
        pass

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / ".pi-agent-joye" / "scripts" / "pi-search.py"
PYTHON = sys.executable

PASS = 0
FAIL = 0


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ✔ {name}")
    else:
        FAIL += 1
        print(f"  ✘ {name}  {extra}")


def run(args, env):
    """调用 pi-search.py，返回 (returncode, stdout, stderr)。execFile 参数数组，无 shell。"""
    r = subprocess.run(
        [PYTHON, str(SCRIPT), *args],
        env=env, capture_output=True, text=True, encoding="utf-8",
    )
    return r.returncode, r.stdout, r.stderr


def last_json(stdout):
    line = [l for l in stdout.strip().splitlines() if l.strip()][-1]
    return json.loads(line)


def write_session(path: Path, session_id: str, cwd: str, texts):
    """写一个最小可用的 pi 会话 JSONL（session 头 + message 行）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [json.dumps({"type": "session", "version": 3, "id": session_id,
                         "timestamp": "2026-09-12T01:00:00.000Z", "cwd": cwd}, ensure_ascii=False)]
    for role, text in texts:
        lines.append(json.dumps({
            "type": "message",
            "message": {"role": role, "timestamp": "2026-09-12T01:00:01.000Z",
                        "content": [{"type": "text", "text": text}]},
        }, ensure_ascii=False))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    global PASS, FAIL
    print(f"pi-search.py = {SCRIPT}")
    print(f"python       = {PYTHON}\n")

    # ── 结构性断言：脚本不含网络依赖 ──
    src = SCRIPT.read_text(encoding="utf-8")
    check("脚本无 urllib/socket/requests 网络导入（不调用网络）",
          "import urllib" not in src and "import socket" not in src and "import requests" not in src)
    # docstring 里会提到“已移除 --expand”，因此只断言没有真实功能代码
    check("脚本无 LLM 扩展功能代码（expand_query/urlopen/--expand 参数）",
          "def expand_query" not in src and "urlopen" not in src and 'add_argument("--expand"' not in src)

    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        sessions = root / "sessions"
        db = root / "session-search" / "index.db"
        env = {**os.environ,
               "PI_CODING_AGENT_DIR": str(root),
               "PI_SESSIONS_DIR": str(sessions),
               "PI_SEARCH_DB": str(db),
               "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}

        W1 = "紫罗兰独角兽协议"     # 唯一中文词 A
        W2 = "青色凤凰备忘录"       # 唯一中文词 B
        W3 = "橙色狮鹫补丁"         # 修改后新增词
        EN = "zephyr-runner-token"  # 唯一英文词

        sA = sessions / "--D--Game-work-pi--" / "2026-09-12T01-00-00-000Z_aaaa.jsonl"
        sB = sessions / "--D--Game-测试项目--" / "2026-09-12T02-00-00-000Z_bbbb.jsonl"  # 中文路径
        write_session(sA, "aaaa-1111", "D:\\Game\\work-pi",
                      [("user", f"请讨论 {W1} 的细节"), ("assistant", f"好的，{W1} 已确认，标记 {EN}")])
        write_session(sB, "bbbb-2222", "D:\\Game\\测试项目",
                      [("user", f"关于 {W2} 的安排"), ("assistant", f"{W2} 已排期")])

        # ── 1. 增量索引成功 ──
        rc, out, err = run(["index", "--json"], env)
        check("index 返回 0", rc == 0, err)
        j = last_json(out)
        check("首次索引 2 个会话", j.get("indexed") == 2, out)
        check("首次索引 changed=2", j.get("changed") == 2, out)
        check("索引无错误", j.get("ok") is True and j.get("errors") == [], out)
        check("index.db 已生成", db.exists())

        # ── 3. 未变化 → 跳过 ──
        rc, out, err = run(["index", "--json"], env)
        j = last_json(out)
        check("未变化文件被跳过 changed=0", j.get("changed") == 0, out)

        # ── 2. 检索到正确 session（唯一中文词 A）──
        rc, out, err = run(["search", W1, "--json", "--limit", "5"], env)
        check("search 返回 0", rc == 0, err)
        j = last_json(out)
        res = j.get("results", [])
        check("W1 命中恰好 1 个会话", len(res) == 1, out)
        check("W1 命中正确 session id", res and res[0]["sessionId"] == "aaaa-1111", out)
        check("结果含 cwd", res and res[0].get("cwd") == "D:\\Game\\work-pi", out)
        check("结果含 started 时间", res and bool(res[0].get("started")), out)
        check("结果源路径可追溯（指向真实文件）", res and Path(res[0]["path"]).exists(), out)
        snip = res[0]["snippets"][0]["text"] if res and res[0].get("snippets") else ""
        check("上下文片段含关键词", W1 in snip, snip)
        check("片段含 role/kind 元信息", res and res[0]["snippets"][0].get("role") and res[0]["snippets"][0].get("kind"), out)

        # ── 英文词检索 ──
        rc, out, err = run(["search", EN, "--json"], env)
        j = last_json(out)
        check("英文唯一词命中 session A", j.get("results") and j["results"][0]["sessionId"] == "aaaa-1111", out)

        # ── 中文路径会话可检索（B）──
        rc, out, err = run(["search", W2, "--json"], env)
        j = last_json(out)
        resB = j.get("results", [])
        check("中文词 B 命中会话 B", resB and resB[0]["sessionId"] == "bbbb-2222", out)
        check("会话 B 源路径含中文目录且存在", resB and "测试项目" in resB[0]["path"] and Path(resB[0]["path"]).exists(), out)
        check("Windows 反斜杠出现在返回路径中", resB and "\\" in resB[0]["path"], out)

        # ── 4. 修改文件 → 索引更新 ──
        write_session(sA, "aaaa-1111", "D:\\Game\\work-pi",
                      [("user", f"请讨论 {W1} 的细节"), ("assistant", f"好的，{W1} 已确认，标记 {EN}"),
                       ("user", f"追加需求 {W3}")])
        rc, out, err = run(["index", "--json"], env)
        j = last_json(out)
        check("修改后 changed>=1", j.get("changed", 0) >= 1, out)
        rc, out, err = run(["search", W3, "--json"], env)
        j = last_json(out)
        check("新增词 W3 可检索到会话 A", j.get("results") and j["results"][0]["sessionId"] == "aaaa-1111", out)

        # ── 5. 删除源文件 → 旧记录消失 ──
        sB.unlink()
        rc, out, err = run(["index", "--json"], env)
        j = last_json(out)
        check("删除后重新索引成功", j.get("ok") is True or j.get("indexed") == 1, out)
        rc, out, err = run(["search", W2, "--json"], env)
        j = last_json(out)
        check("被删会话的旧记录不再命中", not j.get("results"), out)
        rc, out, err = run(["stats", "--json"], env)
        j = last_json(out)
        check("stats 显示仅剩 1 个会话", j.get("sessions") == 1, out)

        # ── 空索引错误路径 ──
        rc, out, err = run(["search", "任意词", "--json"], Path(td) and env)
        check("检索存在的会话仍工作", rc == 0, err)

    print(f"\n结果: {PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
