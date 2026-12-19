# -*- coding: utf-8 -*-
"""Test C — mem0 端到端测试（受控 venv + 真实配置 + 一次性测试用户）。

隔离原则：
  - MEM0_USER_ID = qwe-e2e-<随机>：测试记忆只落在一次性用户命名空间，不碰真实用户 qwe 的记忆。
  - MEM0_DATA_DIR / MEM0_HISTORY_PATH = 临时目录：真实 mem0-data 零写入。
  - MEM0_CONFIG = 仓库真实配置（embedder/llm 走真凭据链路）。
  - 测试结束删除全部测试记忆；list 验证无残留。
  - 所有输出做密钥防泄露断言（DEEPSEEK_API_KEY 值绝不出现）。

前置：.runtime/mem0-venv 已安装 mem0ai（+torch/sentence-transformers 若用本地 embedder）。
venv 缺失时输出 BLOCKED 并以 2 退出——不算通过，也不算失败（诚实降级）。

运行:
  python .pi-agent-joye/tests/test_mem0_e2e.py [--keep-tmp]
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8")
    except Exception:
        pass

REPO = Path(__file__).resolve().parents[2]
CLI = REPO / ".pi-agent-joye" / "scripts" / "mem0-cli.py"
VENV_PY = REPO / ".runtime" / "mem0-venv" / "Scripts" / "python.exe"
REAL_CONFIG = REPO / ".pi-agent-joye" / "mem0-config.json"

PASS = 0
FAIL = 0
SECRETS = [v for k, v in os.environ.items() if "API_KEY" in k and v and len(v) >= 8]


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ✔ {name}")
    else:
        FAIL += 1
        print(f"  ✘ {name}  {extra}")


def no_secret_leak(label, *texts):
    """断言任何输出都不含环境变量里的密钥值。"""
    for t in texts:
        for s in SECRETS:
            if s and s in (t or ""):
                check(f"{label}: 输出不含密钥", False, "检测到密钥值泄露！")
                return
    check(f"{label}: 输出不含密钥", True)


def run_cli(args, env, timeout=180):
    t0 = time.time()
    r = subprocess.run([str(VENV_PY), str(CLI), *args], env=env,
                       capture_output=True, text=True, encoding="utf-8", timeout=timeout)
    return r, time.time() - t0


def last_json(stdout):
    lines = [l for l in (stdout or "").strip().splitlines() if l.strip()]
    return json.loads(lines[-1]) if lines else {}


def main():
    keep_tmp = "--keep-tmp" in sys.argv
    print(f"venv python = {VENV_PY}")
    print(f"mem0-cli    = {CLI}")
    print(f"config      = {REAL_CONFIG}\n")

    if not VENV_PY.exists():
        print("BLOCKED: mem0 venv 不存在（.runtime/mem0-venv）。这是诚实降级，不算测试通过。")
        sys.exit(2)
    if not CLI.exists():
        print("BLOCKED: mem0-cli.py 不存在。")
        sys.exit(2)

    rid = f"E2E-{uuid.uuid4().hex[:8].upper()}"
    test_user = f"qwe-e2e-{uuid.uuid4().hex[:6]}"
    tmp = Path(tempfile.mkdtemp(prefix="mem0-e2e-"))
    env = {**os.environ,
           "MEM0_CONFIG": str(REAL_CONFIG),
           "MEM0_USER_ID": test_user,
           "MEM0_DATA_DIR": str(tmp / "data"),
           "MEM0_HISTORY_PATH": str(tmp / "history.db"),
           "MEM0_TELEMETRY": "False",
           "HF_ENDPOINT": os.environ.get("HF_ENDPOINT", "https://hf-mirror.com"),
           "HF_HUB_OFFLINE": "1",  # 模型已预热缓存；离线加载，避免网络修订检查拖慢
           "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    print(f"test user   = {test_user}")
    print(f"rid         = {rid}")
    print(f"tmp dataDir = {tmp}\n")

    try:
        # ── 1. status：受控环境可用 ──
        r, dt = run_cli(["status", "--json"], env, timeout=120)
        j = last_json(r.stdout)
        check("status 返回 0", r.returncode == 0, r.stderr[-300:])
        check("status ok=true（受控环境+配置+凭据齐备）", j.get("ok") is True, json.dumps(j, ensure_ascii=False)[:300])
        check("status 报告 mem0 版本", bool(j.get("mem0Version")), j)
        check("status userId=测试用户", j.get("userId") == test_user, j)
        check("status 使用受控 venv 解释器", str(VENV_PY).replace("\\", "/") in str(j.get("python", "")).replace("\\", "/"), j)
        no_secret_leak("status", r.stdout, r.stderr)
        print(f"    (status {dt:.1f}s, mem0 {j.get('mem0Version')})")

        # ── 2. add：写入带唯一 rid 的测试记忆 ──
        content = (f"Test memory {rid}: The user's favorite editor color theme is called "
                   f"Cyan Dusk (青色黄昏), and the user formats code with left Ctrl+Space every day.")
        r, dt_add = run_cli(["add", content, "--json"], env, timeout=240)
        j = last_json(r.stdout)
        ids = j.get("ids") or []
        check("add 返回 0", r.returncode == 0, r.stderr[-300:])
        check("add ok=true", j.get("ok") is True, json.dumps(j, ensure_ascii=False)[:300])
        check("add 返回记忆 id（LLM 事实抽取成功）", len(ids) >= 1, j)
        no_secret_leak("add", r.stdout, r.stderr)
        print(f"    (add {dt_add:.1f}s, ids={ids})")

        # ── 3. search：换措辞召回（不含原关键词 theme 名/rid）──
        query = "which color scheme does the user like when editing code"
        r, dt_search = run_cli(["search", query, "5", "--json"], env, timeout=240)
        j = last_json(r.stdout)
        results = j.get("results") or []
        check("search 返回 0", r.returncode == 0, r.stderr[-300:])
        blob = json.dumps(results, ensure_ascii=False)
        check("换措辞检索命中测试记忆（rid 或主题名出现）",
              (rid in blob) or ("Cyan Dusk" in blob), blob[:400])
        check("召回带相似度分数", bool(results) and results[0].get("score", 0) > 0, results[:1])
        no_secret_leak("search", r.stdout, r.stderr)
        print(f"    (search {dt_search:.1f}s, top={results[0] if results else None})")

        # 中文措辞召回（信息性：MiniLM 英文向模型，中文效果供参考，不作硬性断言）
        r, dt_cn = run_cli(["search", "他编辑代码时喜欢什么配色", "5", "--json"], env, timeout=240)
        try:
            cn_results = last_json(r.stdout).get("results") or []
            cn_hit = (rid in json.dumps(cn_results, ensure_ascii=False)) or ("青色黄昏" in json.dumps(cn_results, ensure_ascii=False))
            print(f"    (信息性) 中文措辞召回: {'命中' if cn_hit else '未命中'} ({dt_cn:.1f}s)")
        except Exception as e:
            print(f"    (信息性) 中文措辞召回解析失败: {e}")

        # ── 4. delete：删除测试记忆 ──
        deleted_ok = True
        for mid in ids:
            r, _ = run_cli(["delete", mid, "--json"], env, timeout=120)
            j = last_json(r.stdout)
            if not (r.returncode == 0 and j.get("ok") is True):
                deleted_ok = False
                print(f"    delete {mid} 失败: {r.stderr[-200:]}")
        check("delete 全部测试记忆成功", deleted_ok and len(ids) > 0)
        no_secret_leak("delete", r.stdout, r.stderr)

        # ── 5. 复查：删除后不再召回，list 无残留 ──
        r, _ = run_cli(["search", query, "5", "--json"], env, timeout=240)
        j = last_json(r.stdout)
        blob = json.dumps(j.get("results") or [], ensure_ascii=False)
        check("删除后同查询不再命中测试记忆", (rid not in blob) and ("Cyan Dusk" not in blob), blob[:300])
        r, _ = run_cli(["list", "--json"], env, timeout=120)
        j = last_json(r.stdout)
        check("list 无残留（测试用户命名空间为空）", j.get("results") == [], json.dumps(j, ensure_ascii=False)[:300])

        # ── 6. 降级路径：缺配置/缺凭据 → 明确原因，不伪造成功 ──
        env_bad_cfg = {**env, "MEM0_CONFIG": str(tmp / "no-such-config.json")}
        r, _ = run_cli(["status", "--json"], env_bad_cfg, timeout=60)
        j = last_json(r.stdout)
        check("缺配置: status ok=false", j.get("ok") is False, j)
        check("缺配置: 原因指明配置文件不存在", "不存在" in str(j.get("reason", "")), j)
        no_secret_leak("status-缺配置", r.stdout, r.stderr)

        bad_key_cfg = tmp / "bad-key-config.json"
        bad_key_cfg.write_text(json.dumps({
            "mem0": {
                "embedder": {"provider": "openai", "config": {"api_key_env": "E2E_NO_SUCH_KEY_XYZ"}},
                "llm": {"provider": "openai", "config": {"api_key_env": "E2E_NO_SUCH_KEY_XYZ"}},
                "vector_store": {"provider": "qdrant", "config": {}},
            }
        }), encoding="utf-8")
        env_bad_key = {**env, "MEM0_CONFIG": str(bad_key_cfg)}
        r, _ = run_cli(["status", "--json"], env_bad_key, timeout=60)
        j = last_json(r.stdout)
        check("缺凭据: status ok=false", j.get("ok") is False, j)
        check("缺凭据: 原因指明环境变量未设置", "E2E_NO_SUCH_KEY_XYZ" in str(j.get("reason", "")), j)
        no_secret_leak("status-缺凭据", r.stdout, r.stderr)

        print(f"\n计时参考: add={dt_add:.1f}s search={dt_search:.1f}s（用于设定 recall.budgetMs）")
    finally:
        if keep_tmp:
            print(f"[--keep-tmp] 保留临时目录: {tmp}")
        else:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)

    print(f"\n结果: {PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
