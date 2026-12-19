# -*- coding: utf-8 -*-
"""mem0 CLI（Windows/work-pi 适配版）：status / add / search / list / delete 统一入口。

由 pi 扩展通过受控 Python 解释器显式调用（execFile 参数数组），
不依赖 shebang（原版指向作者 Mac 的 ~/.mem0/venv，在 Windows 上导致 EFTYPE）。

配置解析（优先级从高到低）：
  配置文件:   MEM0_CONFIG     > PI_CODING_AGENT_DIR/mem0-config.json
  用户 ID:    MEM0_USER_ID    > 配置文件 user_id > "qwe"（不再固定为 joye）
  数据目录:   MEM0_DATA_DIR   > 配置文件 data_dir > PI_CODING_AGENT_DIR/mem0-data

安全：任何输出（stdout/stderr/--json）都不得包含 API key 等密钥或完整私密记忆。

用法:
  mem0-cli.py status [--json]              # 本地可用性检查（不访问网络）
  mem0-cli.py add "内容" [--json]
  mem0-cli.py search "查询" [N] [--json] [--also "补充查询"...]
  mem0-cli.py list [--json]
  mem0-cli.py delete <memory_id> [--json]
"""
import copy
import json
import os
import re
import sys
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except Exception:
        pass

DEFAULT_USER = "qwe"


def safe_error(value, limit=500):
    """脱敏并限制异常文本；不允许 JSON 模式把凭据值带到 stdout。"""
    text = str(value)
    sensitive_name = re.compile(r"key|token|secret|password|authorization|credential", re.I)
    for name, secret in os.environ.items():
        if secret and len(secret) >= 6 and sensitive_name.search(name):
            text = text.replace(secret, "[REDACTED]")
    text = re.sub(r"(Authorization\s*[:=]?\s*(?:Bearer\s+)?)[^\s,;\"'}]+",
                  r"\1[REDACTED]", text, flags=re.I)
    text = re.sub(r"((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;\"'}]+",
                  r"\1[REDACTED]", text, flags=re.I)
    return text if len(text) <= limit else text[:limit - 1] + "…"


def pi_dir() -> Path:
    env = os.environ.get("PI_CODING_AGENT_DIR")
    return Path(env) if env else Path.home() / ".pi" / "agent"


def config_path() -> Path:
    env = os.environ.get("MEM0_CONFIG")
    if env:
        return Path(env)
    return pi_dir() / "mem0-config.json"


def user_id(cfg: dict) -> str:
    return os.environ.get("MEM0_USER_ID") or cfg.get("user_id") or DEFAULT_USER


def data_dir(cfg: dict) -> Path:
    env = os.environ.get("MEM0_DATA_DIR")
    if env:
        return Path(env)
    return Path(cfg.get("data_dir") or (pi_dir() / "mem0-data"))


def load_cfg() -> dict:
    p = config_path()
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:
        raise SystemExit(f"[mem0-cli] 配置解析失败 {p}: {e}")


def resolve_api_key_env(conf: dict) -> None:
    """把 embedder/llm 段里的 api_key_env 解析成 api_key（值只进内存，绝不打印/落盘）。

    配置文件里只写环境变量名（可安全提交/展示），真实密钥仅存在于进程环境。
    """
    for section in ("embedder", "llm"):
        inner = (conf.get(section) or {}).get("config")
        if not isinstance(inner, dict):
            continue
        env_name = inner.pop("api_key_env", None) or inner.pop("env_key", None)
        if env_name and not inner.get("api_key"):
            val = os.environ.get(env_name)
            if val:
                inner["api_key"] = val


def build_config(cfg: dict) -> dict:
    """组装 mem0 Memory.from_config 配置；数据目录注入 vector_store（本地 Qdrant 持久化）。"""
    # deepcopy：密钥解析只发生在副本上，原始 cfg（含 api_key_env 名字）保持不变，
    # 供 status 的凭据检查继续给出精确的缺失原因。
    conf = copy.deepcopy(dict(cfg.get("mem0") or cfg.get("config") or {}))
    if not conf:
        raise ConfigError("mem0-config.json 缺少 mem0 配置段（embedder/llm/vector_store）")
    resolve_api_key_env(conf)
    ddir = data_dir(cfg)
    ddir.mkdir(parents=True, exist_ok=True)
    vs = conf.setdefault("vector_store", {})
    if vs.get("provider", "qdrant") == "qdrant":
        vs["provider"] = "qdrant"
        vcfg = vs.setdefault("config", {})
        # 本地文件持久化，不依赖外部 Qdrant 服务
        vcfg.setdefault("path", str(ddir / "qdrant"))
        vcfg.setdefault("on_disk", True)
        vcfg.pop("host", None)
        vcfg.pop("port", None)
    return conf


class ConfigError(Exception):
    pass


# 常见 embedding provider → 所需凭据的环境变量名（只检查存在性，绝不打印值）
EMBEDDER_KEY_ENVS = {
    "openai": ["OPENAI_API_KEY"],
    "azure_openai": ["AZURE_OPENAI_API_KEY"],
    "gemini": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    "groq": ["GROQ_API_KEY"],
    "together": ["TOGETHER_API_KEY"],
    "cohere": ["COHER_API_KEY"],
    "dashscope": ["DASHSCOPE_API_KEY"],
    "litellm": ["OPENAI_API_KEY"],
    "vertexai": ["GOOGLE_APPLICATION_CREDENTIALS"],
    "ollama": [],          # 本地服务
    "huggingface": [],     # 本地推理（需要 sentence_transformers 已安装）
}


def check_credentials(section: dict, kind: str) -> str | None:
    """返回缺失原因字符串；None 表示凭据可解析。不打印任何密钥值。"""
    if not section:
        return f"配置缺少 {kind} 段"
    provider = section.get("provider", "openai")
    inner = section.get("config") or {}
    if inner.get("api_key"):
        return None
    env_key = inner.get("api_key_env") or inner.get("env_key")
    if env_key:
        return None if os.environ.get(env_key) else f"{kind} 凭据缺失: 环境变量 {env_key} 未设置"
    envs = EMBEDDER_KEY_ENVS.get(provider)
    if envs is None:
        return None  # 未知 provider：交给运行时报错
    if not envs:
        if provider == "huggingface":
            try:
                import sentence_transformers  # noqa: F401
            except ImportError:
                return "huggingface embedder 需要 sentence_transformers（未安装）"
        if provider == "ollama":
            return None  # 运行时再探测本地服务
        return None
    if any(os.environ.get(k) for k in envs):
        return None
    return f"{kind} 凭据缺失: 需要 {'/'.join(envs)} 之一（provider={provider}）"


def cmd_status(cfg: dict) -> dict:
    """本地可用性检查：配置存在 + mem0 可导入 + embedder/llm 凭据可解析。不访问网络。"""
    problems = []
    p = config_path()
    if not p.exists():
        problems.append(f"配置不存在: {p}（参考 mem0-config.example.json，含 embedding/LLM 凭据要求）")
    else:
        try:
            build_config(cfg)
        except ConfigError as e:
            problems.append(str(e))
        except Exception as e:
            problems.append(f"配置无效: {e}")
    try:
        import mem0  # noqa: F401
        mem0_version = getattr(mem0, "__version__", "unknown")
    except ImportError as e:
        problems.append(f"mem0 未安装在受控环境（{sys.executable}）: {e}")
        mem0_version = None
    if not problems:
        for kind in ("embedder", "llm"):
            reason = check_credentials((cfg.get("mem0") or cfg.get("config") or {}).get(kind), kind)
            if reason:
                problems.append(reason)
    ok = not problems
    return {
        "ok": ok,
        "reason": None if ok else "; ".join(problems),
        "userId": user_id(cfg),
        "configPath": str(p),
        "python": sys.executable,
        "mem0Version": mem0_version,
        "dataDir": str(data_dir(cfg)),
        # 有值时表示 embedding 走本地量化模型；None 表示 fastembed 默认缓存里的 fp32 模型。
        # 两者维度相同、tokenizer 相同，只有 ONNX 权重精度不同（见 mem0-build-model.py）。
        "embedModelPath": embed_model_path(),
    }


def embed_model_path():
    """本地量化模型目录（含 onnx/model.onnx 才算可用），未构建时返回 None。

    目录布局与 HF snapshot 一致，直接作为 fastembed 的 specific_model_path：
    specific_model_path 会跳过下载与缓存查找，因此离线环境也能稳定加载。

    查找顺序：MEM0_EMBED_MODEL_PATH > <runtime>/mem0-model-jina-zh-uint8。
    后者是 mem0-build-model.py 的默认输出，用于手工执行 CLI/重算脚本时不必额外导出
    环境变量（Node 调用走 memory-config.json 的 extraEnv，显式值优先）。
    """
    candidates = []
    raw = os.environ.get("MEM0_EMBED_MODEL_PATH")
    if raw:
        candidates.append(Path(raw))
    try:
        candidates.append(Path(sys.executable).resolve().parents[2] / "mem0-model-jina-zh-uint8")
    except Exception:
        pass  # 推导失败只影响约定目录，不影响显式配置
    for root in candidates:
        if (root / "onnx" / "model.onnx").is_file():
            return str(root)
    return None


def _install_local_embed_model():
    """让 mem0 的 fastembed provider 使用 MEM0_EMBED_MODEL_PATH 指定的本地模型。

    mem0 的 FastEmbedEmbedding 固定调用 TextEmbedding(model_name=...) 且不透传参数，
    无法在配置里指定模型目录。这里替换模块内的工厂函数，属于最小侵入的本地适配：
    类在调用时按模块全局查找 TextEmbedding，因此补丁对已导入的类同样生效。
    必须在 `from mem0 import Memory` 之后打补丁（此前 fastembed provider 模块可能尚未导入）。
    """
    path = embed_model_path()
    if not path:
        return False
    import mem0.embeddings.fastembed as fe
    if getattr(fe, "_workpi_model_path", None) == path:
        return True
    real = fe.TextEmbedding

    def factory(*args, **kwargs):
        kwargs.setdefault("specific_model_path", path)
        return real(*args, **kwargs)

    fe.TextEmbedding = factory
    fe._workpi_model_path = path
    return True


def get_memory(cfg: dict):
    from mem0 import Memory
    _install_local_embed_model()
    return Memory.from_config(config_dict=build_config(cfg))


def _as_results(res):
    """mem0 不同版本返回 list 或 {"results": [...]}，统一成 list。"""
    if isinstance(res, dict):
        return res.get("results", [])
    if isinstance(res, list):
        return res
    return []


def cmd_add(cfg: dict, content: str, memory=None) -> dict:
    # memory 由 mem0-daemon 注入：常驻进程复用同一个 Memory 实例。
    # 嵌入式 Qdrant 同进程内也不允许第二个实例，必须复用。
    m = memory or get_memory(cfg)
    res = m.add(content, user_id=user_id(cfg))
    ids = [str(r.get("id", "")) for r in _as_results(res) if isinstance(r, dict)]
    return {"ok": True, "ids": ids}


def split_search_args(argv):
    """解析 search 的位置参数与可重复的 --also；返回 (query, limit, also)。"""
    positional = []
    also = []
    i = 0
    while i < len(argv):
        if argv[i] == "--also":
            i += 1
            if i < len(argv) and argv[i] != "--json":
                also.append(argv[i])
        elif argv[i] != "--json":
            positional.append(argv[i])
        i += 1
    query = positional[0] if positional else ""
    limit = int(positional[1]) if len(positional) > 1 and positional[1].isdigit() else 5
    return query, limit, also


def cmd_search(cfg: dict, query: str, limit: int, also=None, memory=None) -> dict:
    """在同一进程内依次查询 query + --also 查询。

    多个查询共用一次解释器/模型冷启动（实测每次冷启动 ~12s，嵌入式 Qdrant 不允许
    并发访问，因此多进程并行不可行、顺序多进程又装不进单轮预算）。补充查询失败只
    记录在对应 lane 上，不影响主查询结果。
    """
    m = memory or get_memory(cfg)
    uid = user_id(cfg)
    queries = [query] + [q for q in (also or []) if q]
    merged: dict = {}
    lanes = []
    for q in queries:
        try:
            try:
                # mem0 2.x：顶层 user_id 被拒，必须走 filters
                res = m.search(q, filters={"user_id": uid}, limit=limit)
            except (TypeError, ValueError):
                res = m.search(q, user_id=uid, limit=limit)
        except Exception as e:
            # 单条查询失败不拖垮其它查询（补充查询的失败必须被容忍）
            lanes.append({"query": q, "ok": False,
                          "error": safe_error(f"{type(e).__name__}: {e}", 200)})
            continue
        items = []
        for it in _as_results(res):
            if not isinstance(it, dict):
                continue
            items.append({
                "id": str(it.get("id", "")),
                "score": float(it.get("score") or 0.0),
                "memory": str(it.get("memory", "")),
                "created_at": str(it.get("created_at") or "")[:10],
            })
        lanes.append({"query": q, "ok": True, "ids": [it["id"] for it in items]})
        for it in items:
            prev = merged.get(it["id"])
            if prev is None or it["score"] > prev["score"]:
                merged[it["id"]] = it
    if not any(lane["ok"] for lane in lanes):
        first = lanes[0]["error"] if lanes else "未提供查询"
        return {"ok": False, "error": first, "results": [], "lanes": lanes}
    return {"ok": True, "results": list(merged.values()), "lanes": lanes}


def cmd_list(cfg: dict, memory=None) -> dict:
    m = memory or get_memory(cfg)
    uid = user_id(cfg)
    try:
        # mem0 2.x：顶层 user_id 被拒，必须走 filters
        res = m.get_all(filters={"user_id": uid}, limit=100)
    except (TypeError, ValueError):
        try:
            res = m.get_all(filters={"user_id": uid}, top_k=100)
        except (TypeError, ValueError):
            res = m.get_all(user_id=uid, limit=100)
    items = []
    for it in _as_results(res):
        if not isinstance(it, dict):
            continue
        items.append({
            "id": str(it.get("id", "")),
            "memory": str(it.get("memory", "")),
            "created_at": str(it.get("created_at") or "")[:10],
        })
    return {"ok": True, "results": items}


def cmd_delete(cfg: dict, memory_id: str, memory=None) -> dict:
    m = memory or get_memory(cfg)
    m.delete(memory_id=memory_id)
    return {"ok": True, "deleted": memory_id}


def human_search(res: dict) -> str:
    items = res.get("results", [])
    if not items:
        return "（无相关记忆）"
    lines = []
    for it in items:
        ts = it.get("created_at") or ""
        lines.append(f"[{it['id'][:8]}] (score={it['score']:.2f}, date={ts}) {it['memory']}")
    return "\n".join(lines)


def main():
    args = [a for a in sys.argv[1:] if a != "--json"]
    as_json = "--json" in sys.argv[1:]
    if not args:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    try:
        cfg = load_cfg()
    except BaseException as e:
        message = e.code if isinstance(e, SystemExit) else f"{type(e).__name__}: {e}"
        err = {"ok": False, "error": safe_error(message)}
        if as_json:
            print(json.dumps(err, ensure_ascii=False))
        else:
            print(f"[mem0-cli] {err['error']}", file=sys.stderr)
        sys.exit(1)
    # mem0 默认把历史库写到 ~/.mem0/history.db —— 重定向进数据目录，保持隔离与可清理
    os.environ.setdefault("MEM0_HISTORY_PATH", str(data_dir(cfg) / "history.db"))
    # 默认关闭 posthog 遥测（us.i.posthog.com 在本网络环境不可达，徒增延迟；可用环境变量显式开启）
    os.environ.setdefault("MEM0_TELEMETRY", "False")
    # fastembed（ONNX embedder）默认把模型缓存到系统临时目录：临时目录被清理后模型即丢失，
    # 而离线环境（HF_HUB_OFFLINE=1 + huggingface.co 不可达）无法重新下载，embedder 会直接加载失败。
    # 这里统一默认到 venv 所在 .runtime 目录下的稳定路径（与 mem0-venv 同布局约定），
    # 显式 FASTEMBED_CACHE_PATH（生产经 memory-config.json extraEnv 注入）优先于该默认值。
    try:
        _runtime_dir = Path(sys.executable).resolve().parents[2]  # <workspace>/.runtime
        os.environ.setdefault("FASTEMBED_CACHE_PATH", str(_runtime_dir / "fastembed-cache"))
    except Exception:
        pass  # 默认值推导失败不阻断：显式环境变量仍可覆盖
    cmd = args[0]
    try:
        if cmd == "status":
            res = cmd_status(cfg)
            if not as_json and not res["ok"]:
                res.setdefault("reason", "")
            out = res
            text = json.dumps(out, ensure_ascii=False)
        elif cmd == "add":
            if len(args) < 2:
                raise SystemExit("用法: mem0-cli.py add <内容> [--json]")
            out = cmd_add(cfg, args[1])
            text = f"OK {out['ids']}"
        elif cmd == "search":
            query, limit, also = split_search_args(sys.argv[2:])
            if not query:
                raise SystemExit("用法: mem0-cli.py search <查询> [N] [--json] [--also <补充查询>]")
            out = cmd_search(cfg, query, limit, also)
            text = human_search(out)
        elif cmd == "list":
            out = cmd_list(cfg)
            text = "\n".join(f"[{it['id'][:8]}] {it['memory']}" for it in out["results"]) or "（无记忆）"
        elif cmd == "delete":
            if len(args) < 2:
                raise SystemExit("用法: mem0-cli.py delete <memory_id> [--json]")
            out = cmd_delete(cfg, args[1])
            text = f"DELETED {out['deleted']}"
        else:
            print(f"unknown command: {cmd}", file=sys.stderr)
            sys.exit(2)
    except Exception as e:
        err = {"ok": False, "error": safe_error(f"{type(e).__name__}: {e}")}
        if as_json:
            print(json.dumps(err, ensure_ascii=False))
        else:
            print(f"[mem0-cli] {err['error']}", file=sys.stderr)
        sys.exit(1)
    if as_json:
        print(json.dumps(out, ensure_ascii=False))
    else:
        print(text)


if __name__ == "__main__":
    main()
