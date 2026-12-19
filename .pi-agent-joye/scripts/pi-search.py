# -*- coding: utf-8 -*-
"""
pi-search (Windows/work-pi adapted) — 本地会话全文检索（SQLite FTS5，纯本地，无网络调用）

与 joye-pi-agent-config/scripts/pi-search.py 的差异：
  - 路径不再依赖 HOME / ~/.pi/agent / ~/.local/share，改为：
      sessions 目录: PI_SESSIONS_DIR > PI_CODING_AGENT_DIR/sessions > ~/.pi/agent/sessions
      索引数据库:    PI_SEARCH_DB   > PI_CODING_AGENT_DIR/session-search/index.db
  - 移除 LLM 查询扩展（--expand），默认且只允许本地关键词检索。
  - search 支持 --json，输出结构化结果（session ID、时间、cwd、源文件路径、上下文片段）。
  - 索引单文件失败不再静默：stderr 打印具体文件与错误，stdout 汇总 error 数。
  - Windows 路径（反斜杠）与 UTF-8 中文显式支持。

用法:
  pi-search.py index                       # 增量重建索引（跳过未变文件）
  pi-search.py search <关键词> [--limit N] [--json]
  pi-search.py stats [--json]
  pi-search.py open <session_id>
"""
import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

# Windows 控制台/管道 UTF-8（中文必须正常）
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except Exception:
        pass

def _pi_dir() -> Path:
    env = os.environ.get("PI_CODING_AGENT_DIR")
    if env:
        return Path(env)
    return Path.home() / ".pi" / "agent"

def _sessions_dir() -> Path:
    env = os.environ.get("PI_SESSIONS_DIR")
    if env:
        return Path(env)
    return _pi_dir() / "sessions"

def _index_db() -> Path:
    env = os.environ.get("PI_SEARCH_DB")
    if env:
        return Path(env)
    return _pi_dir() / "session-search" / "index.db"

SESSIONS_DIR = _sessions_dir()
INDEX_DB = _index_db()

MAX_TEXT = 20000          # 单块最大索引字符（text/thinking）
MAX_RESULT = 400          # toolResult 输出截断
MAX_SNIPPET = 300         # 结果上下文片段长度

# 泛词表：出现面太广的词不参与稀有度排序（中文 + 英文常见泛词）
STOPWORDS_ALL = {
    "工具", "系统", "软件", "那个", "链接", "报告", "发布", "怎么", "什么", "一个", "了解", "然后", "可以", "看看", "项目", "东西", "问题", "一下", "这个", "需要", "时候",
    "top", "link", "report", "monitor", "check", "system", "tool", "model", "use", "open", "make", "show", "run", "start", "new", "time", "data", "code", "api", "work", "file", "test", "config", "setup", "install", "build", "search", "result",
    "first", "chat", "feed", "paper", "script", "auto", "daily", "track", "class", "plan", "connection", "management", "storage", "存储",
}

# ── 索引 ──────────────────────────────────────────────────────

def connect() -> sqlite3.Connection:
    INDEX_DB.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(INDEX_DB))
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("""CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        cwd TEXT,
        started TEXT,
        updated TEXT,
        mtime REAL NOT NULL,
        size INTEGER NOT NULL,
        preview TEXT,
        transcript TEXT
    )""")
    db.execute("""CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
        id UNINDEXED, role, kind, text, session_id UNINDEXED, ts
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS sessions_path ON sessions(path)")
    with db:
        exists = db.execute("SELECT 1 FROM sqlite_master WHERE name='fts_trigram'").fetchone()
        db.execute("""CREATE VIRTUAL TABLE IF NOT EXISTS fts_trigram USING fts5(
            text, tokenize='trigram'
        )""")
        if not exists:
            db.execute("INSERT INTO fts_trigram(rowid,text) SELECT rowid,text FROM fts")
    return db

def session_meta(path: Path):
    """从 jsonl 提取会话元信息 + 可检索文本块 (role, kind, text, ts)。"""
    session_id = None
    cwd = None
    started = None
    parts = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            t = d.get("type")
            if t == "session":
                session_id = d.get("id")
                cwd = d.get("cwd")
                started = d.get("timestamp")
            elif t == "message":
                m = d.get("message") or {}
                role = m.get("role", "?")
                ts = m.get("timestamp") or d.get("timestamp")
                content = m.get("content")
                if isinstance(content, str):
                    parts.append((role, "text", content, ts))
                elif isinstance(content, list):
                    for b in content:
                        if not isinstance(b, dict):
                            continue
                        bt = b.get("type", "?")
                        if bt == "text":
                            parts.append((role, "text", b.get("text", ""), ts))
                        elif bt == "thinking":
                            parts.append((role, "thinking", b.get("text", ""), ts))
                        elif bt in ("toolCall", "tool_call"):
                            name = b.get("name") or b.get("toolName") or ""
                            args = b.get("arguments") or b.get("input") or {}
                            if isinstance(args, dict):
                                cmd = args.get("command") or args.get("path") or args.get("url") or ""
                                brief = f"{name} {cmd}"[:500]
                            else:
                                brief = f"{name} {args}"[:500]
                            parts.append((role, "toolCall", brief, ts))
                        elif bt in ("toolResult", "tool_result"):
                            raw = b.get("content") or b.get("output") or b.get("text") or ""
                            if isinstance(raw, list):
                                raw = " ".join(str(x.get("text", "")) for x in raw if isinstance(x, dict))
                            parts.append((role, "toolResult", str(raw)[:MAX_RESULT], ts))
            elif t == "custom":
                # 自定义条目（如 session-goal）也可能含可检索文本
                data = d.get("data")
                if isinstance(data, dict):
                    obj = data.get("objective") or data.get("text") or ""
                    if isinstance(obj, str) and obj.strip():
                        parts.append(("custom", d.get("customType") or "custom", obj[:MAX_TEXT], d.get("timestamp")))
    if not session_id:
        # 文件缺少 session 头时用文件名兜底，保证可索引、可追溯
        session_id = path.stem
    return session_id, cwd, started, parts

def index_one(db, path: Path):
    """索引单个会话文件，返回 (id, changed)。文件未变化时跳过；变化时替换旧索引。"""
    st = path.stat()
    row = db.execute("SELECT id, mtime, size FROM sessions WHERE path=?", (str(path),)).fetchone()
    if row and abs(row[1] - st.st_mtime) < 1e-6 and row[2] == st.st_size:
        return row[0], False
    session_id, cwd, started, parts = session_meta(path)
    transcript = "\n".join(t for _, _, t, _ in parts if t)
    preview = transcript[:400].replace("\n", " ")
    db.execute("""INSERT INTO sessions(id, path, cwd, started, updated, mtime, size, preview, transcript)
                  VALUES(?,?,?,?,?,?,?,?,?)
                  ON CONFLICT(id) DO UPDATE SET path=excluded.path, cwd=excluded.cwd,
                    started=excluded.started, updated=excluded.updated, mtime=excluded.mtime,
                    size=excluded.size, preview=excluded.preview, transcript=excluded.transcript""",
               (session_id, str(path), cwd, started,
                datetime.now(timezone.utc).isoformat(), st.st_mtime, st.st_size, preview, transcript))
    delete_fts(db, session_id)
    db.executemany("INSERT INTO fts(id, role, kind, text, session_id, ts) VALUES(?,?,?,?,?,?)",
                   [(f"{session_id}:{i}", r, k, t[:MAX_TEXT], session_id, ts) for i, (r, k, t, ts) in enumerate(parts)])
    db.execute("INSERT INTO fts_trigram(rowid,text) SELECT rowid,text FROM fts WHERE session_id=?", (session_id,))
    return session_id, True

def delete_fts(db, sid):
    db.execute("DELETE FROM fts_trigram WHERE rowid IN (SELECT rowid FROM fts WHERE session_id=?)", (sid,))
    db.execute("DELETE FROM fts WHERE session_id=?", (sid,))

def cmd_index(args):
    db = connect()
    if not SESSIONS_DIR.exists():
        print(json.dumps({"ok": False, "error": f"sessions dir not found: {SESSIONS_DIR}"}) if args.json
              else f"[pi-search] sessions 目录不存在: {SESSIONS_DIR}", file=sys.stderr)
        sys.exit(2)
    files = sorted(SESSIONS_DIR.glob("**/*.jsonl"))
    indexed, changed = 0, 0
    errors = []
    for p in files:
        try:
            db.execute("SAVEPOINT index_file")
            sid, ch = index_one(db, p)
            db.execute("RELEASE index_file")
            if sid:
                indexed += 1
                changed += ch
        except Exception as e:
            db.execute("ROLLBACK TO index_file")
            db.execute("RELEASE index_file")
            # 索引错误必须指出具体文件，不允许无提示忽略
            errors.append({"file": str(p), "error": f"{type(e).__name__}: {e}"})
            print(f"[pi-search] index error: {p}: {type(e).__name__}: {e}", file=sys.stderr)
    # 源文件消失时删除相应索引
    present = {str(p) for p in files}
    for (sid, path) in db.execute("SELECT id, path FROM sessions").fetchall():
        if path not in present:
            db.execute("DELETE FROM sessions WHERE id=?", (sid,))
            delete_fts(db, sid)
    db.commit()
    summary = {
        "ok": len(errors) == 0,
        "indexed": indexed,
        "changed": changed,
        "errors": errors,
        "db": str(INDEX_DB),
        "sessionsDir": str(SESSIONS_DIR),
    }
    if args.json:
        print(json.dumps(summary, ensure_ascii=False))
    else:
        print(f"indexed {indexed} sessions ({changed} changed, {len(errors)} errors), db: {INDEX_DB}")

# ── 检索 ──────────────────────────────────────────────────────

def match_keyword(db, kw, limit):
    """中文 >=3 字用 trigram；短中文 LIKE；英文 unicode61 + BM25。"""
    quoted = '"' + kw.replace('"', '""') + '"'
    if re.search(r"[\u3400-\u9fff]", kw) and len(kw) >= 3:
        return db.execute("""SELECT f.session_id,s.started,s.cwd,s.path,f.role,f.kind,f.text,
            f.rowid,f.ts,bm25(fts_trigram) FROM fts_trigram
            JOIN fts f ON f.rowid=fts_trigram.rowid JOIN sessions s ON s.id=f.session_id
            WHERE fts_trigram MATCH ? ORDER BY bm25(fts_trigram),s.started DESC LIMIT ?""",
            (quoted, limit)).fetchall()
    rows = []
    try:
        rows = db.execute("""
            SELECT f.session_id, s.started, s.cwd, s.path, f.role, f.kind, f.text, f.rowid, f.ts, bm25(fts,0,0,0,1,0,0)
            FROM fts f JOIN sessions s ON s.id = f.session_id
            WHERE fts MATCH ?
            ORDER BY bm25(fts,0,0,0,1,0,0), s.started DESC LIMIT ?
        """, (quoted, limit)).fetchall()
    except sqlite3.OperationalError:
        rows = []
    if not rows or (re.search(r"[\u3400-\u9fff]", kw) and len(kw) < 3):
        escaped = kw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        rows = db.execute("""
            SELECT f.session_id, s.started, s.cwd, s.path, f.role, f.kind, f.text, f.rowid, f.ts, 0.0
            FROM fts f JOIN sessions s ON s.id = f.session_id
            WHERE f.text LIKE ? ESCAPE '\\'
            ORDER BY s.started DESC, f.rowid DESC LIMIT ?
        """, (f"%{escaped}%", limit)).fetchall()
    return rows

def split_tokens(kw: str):
    """按空白/标点拆中文查询，保留英文路径和连字符术语。"""
    return re.findall(r"[\u3400-\u9fff]+|[A-Za-z0-9]+(?:[_.:/\\-]+[A-Za-z0-9]+)*", kw)[:16]

def aggregate(rows, tokens, primary_tokens=None):
    """BM25 候选按会话聚合，覆盖率与倒数排名排序，片段去重。"""
    # Best match per query term, normalized reciprocal ranks across tokenizers.
    # Repeated messages never accumulate unbounded score.
    groups = {}
    for rank, row in enumerate(rows):
        sid, started, cwd, path, role, kind, text, rowid, ts, bm25_score = row
        a = groups.setdefault(sid, {"started": started, "cwd": cwd, "path": path,
            "kws": {}, "score": 0.0, "snips": [], "seen": set()})
        matched = [tok for tok in tokens if tok.lower() in text.lower()]
        for tok in matched:
            a["kws"][tok] = max(a["kws"].get(tok, 0), 1 / (60 + rank + 1))
        if rowid in a["seen"]:
            continue
        a["seen"].add(rowid)
        if matched and len(a["snips"]) < 3:
            pos = min(text.lower().find(tok.lower()) for tok in matched)
            start = max(0, pos - 80)
            excerpt = " ".join(text[start:start + MAX_SNIPPET].split())
            if not any(s["text"] == excerpt for s in a["snips"]):
                a["snips"].append({"role": role, "kind": kind, "ts": ts, "text": excerpt})
    # 扩展词只补召回；命中原查询的会话优先，减少宽泛同义词挤掉原命中。
    return sorted(groups.items(), key=lambda item: (
        len(set(item[1]["kws"]) & set(primary_tokens or tokens)),
        len(item[1]["kws"]), sum(item[1]["kws"].values()), item[1]["started"] or ""), reverse=True)

def cmd_search(args):
    db = connect()
    if db.execute("SELECT count(*) FROM fts").fetchone()[0] == 0:
        msg = "索引为空，先运行: pi-search index"
        if args.json:
            print(json.dumps({"ok": False, "error": msg, "results": []}, ensure_ascii=False))
        else:
            print(msg, file=sys.stderr)
        sys.exit(1)
    q = args.query.strip()
    tokens = []
    for tok in split_tokens(q):
        if tok and tok not in tokens:
            tokens.append(tok)
    if not tokens:
        print(json.dumps({"ok": False, "error": "请输入中文或英文关键词", "results": []}, ensure_ascii=False))
        return
    primary_tokens = list(tokens)
    for extra in getattr(args, "also", []):
        for tok in split_tokens(extra):
            if tok and tok not in tokens:
                tokens.append(tok)
    all_rows = []
    lanes = [match_keyword(db, tok, 200) for tok in tokens]
    # Interleave BM25-ranked lanes so query order does not swamp later terms.
    for rank in range(max((len(lane) for lane in lanes), default=0)):
        for lane in lanes:
            if rank < len(lane):
                all_rows.append(lane[rank])
    ordered = aggregate(all_rows, tokens, primary_tokens)
    results = []
    for sid, a in ordered[:args.limit]:
        results.append({
            "sessionId": sid,
            "started": a["started"],
            "cwd": a["cwd"],
            "path": a["path"],
            "hits": sorted(a["kws"]),
            "snippets": a["snips"],
        })
        if getattr(args, "context", False):
            transcript = db.execute("SELECT transcript FROM sessions WHERE id=?", (sid,)).fetchone()[0] or ""
            windows = []
            for tok in tokens:
                for match in list(re.finditer(re.escape(tok), transcript, re.IGNORECASE))[:3]:
                    start = max(0, match.start() - 500)
                    end = min(len(transcript), start + 2500)
                    if windows and start <= windows[-1][1] and start >= windows[-1][0]:
                        continue
                    windows.append((start, end))
            results[-1]["context"] = "\n[…]\n".join(transcript[s:e] for s,e in sorted(windows))[:8000]
    if args.json:
        print(json.dumps({"ok": True, "query": q, "tokens": tokens, "results": results}, ensure_ascii=False))
        return
    if not results:
        print("无结果")
        return
    for r in results:
        t = (r["started"] or "")[:16].replace("T", " ")
        print(f"── {r['sessionId']}  [{t}]  cwd={r['cwd'] or '?'}  hits={r['hits']}")
        print(f"   源文件: {r['path']}")
        for s in r["snippets"]:
            print(f"   [{s['role']}/{s['kind']}] …{s['text']}…")

def cmd_stats(args):
    db = connect()
    n_s = db.execute("SELECT count(*) FROM sessions").fetchone()[0]
    n_f = db.execute("SELECT count(*) FROM fts").fetchone()[0]
    size = INDEX_DB.stat().st_size if INDEX_DB.exists() else 0
    if args.json:
        print(json.dumps({"ok": True, "sessions": n_s, "ftsRows": n_f,
                          "dbSizeBytes": size, "db": str(INDEX_DB),
                          "sessionsDir": str(SESSIONS_DIR)}, ensure_ascii=False))
    else:
        print(f"sessions: {n_s}, fts rows: {n_f}, db size: {size/1024:.0f} KB, db: {INDEX_DB}")

def cmd_open(args):
    db = connect()
    row = db.execute("SELECT path FROM sessions WHERE id=?", (args.id,)).fetchone()
    print(row[0] if row else "not found")

def main():
    ap = argparse.ArgumentParser(description="pi 会话全文检索（FTS5，本地关键词，无网络）")
    sub = ap.add_subparsers(dest="cmd")
    p = sub.add_parser("index")
    p.add_argument("--json", action="store_true")
    p = sub.add_parser("search")
    p.add_argument("query")
    p.add_argument("--limit", type=int, default=30)
    p.add_argument("--json", action="store_true")
    p.add_argument("--context", action="store_true", help="返回命中附近上下文，每会话最多8000字符")
    p.add_argument("--also", action="append", default=[], help="补充关键词，与原查询同次检索；每词作为文本匹配")
    p = sub.add_parser("stats")
    p.add_argument("--json", action="store_true")
    p = sub.add_parser("open")
    p.add_argument("id")
    args = ap.parse_args()
    if args.cmd == "index":
        cmd_index(args)
    elif args.cmd == "search":
        cmd_search(args)
    elif args.cmd == "stats":
        cmd_stats(args)
    elif args.cmd == "open":
        cmd_open(args)
    else:
        ap.print_help()
        sys.exit(2)

if __name__ == "__main__":
    main()
