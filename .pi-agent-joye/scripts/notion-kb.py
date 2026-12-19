"""Notion 知识库真源工具（P1）：写入、回读校验、增量同步与本地缓存。

真源在 Notion 数据库；本地 `knowledge/notion-cache/*.md` 是可丢弃的派生缓存，
由 `knowledge-search.py --reindex` 建立离线索引供 `knowledge_search` 检索。

设计边界：
- 凭据只从环境变量 NOTION_TOKEN/NOTION_DATABASE_ID 或 `.pi-agent-joye/notion.json` 读取，
  绝不打印、不落盘到仓库；缺少凭据时立即失败，不发任何匿名请求。
- 所有命令都输出单个 JSON 对象到 stdout；失败以非零退出码结束。
- 请求串行发出，429 按 Retry-After 退避，最多重试 3 次。
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

PI_DIR = Path(__file__).resolve().parents[1]
WORKSPACE_DIR = PI_DIR.parent
DEFAULT_CONFIG_FILE = PI_DIR / "notion.json"
DEFAULT_API_BASE = "https://api.notion.com"
# Notion 原生 Markdown 接口所需的 API 版本。
NOTION_VERSION = "2026-03-11"
CACHE_DIRNAME = "notion-cache"
STATE_FILENAME = ".state.json"

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_CONFIG = 2
EXIT_CONFLICT = 3


class KbError(Exception):
    """带机器可读 code 与退出码的业务错误；消息只含脱敏文本。"""

    def __init__(self, message, code="error", exit_code=EXIT_ERROR, extra=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.exit_code = exit_code
        self.extra = extra or {}


# ── 基础工具 ─────────────────────────────────────────────────


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalize_markdown(text):
    """Notion 回读会规范化空白；比对 hash 前先做同样的收敛。"""
    lines = [line.rstrip() for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    out = []
    for line in lines:
        if line or (out and out[-1]):
            out.append(line)
    return "\n".join(out).strip()


def content_signature(text):
    """回读比对用的内容签名：去掉 Markdown 记号、链接与空白，只留可见字符。

    真实 Notion 会把正文重新结构化（标题层级、列表符号、裸链接转义等都与写入时不同），
    字节级 hash 永远对不上；用签名可以把“结构差异”排除，同时仍能发现段落/表格内容丢失。
    """
    t = normalize_markdown(text)
    t = re.sub(r"</?[a-zA-Z][^>]*>", " ", t)  # Notion 回读会把加粗/行内码渲染成 <b>/<code>
    t = re.sub(r"```+", " ", t)
    t = re.sub(r"https?://[^\s)]+", " ", t)
    t = re.sub(r"[#>*_`\[\]()!|~\-—–]+", " ", t)
    t = re.sub(r"\s+", "", t)
    return t


def sanitize(message, token=None):
    """错误文本脱敏：绝不把凭据回显到 stdout 或日志。"""
    text = str(message)
    if token:
        text = text.replace(token, "[REDACTED]")
    text = re.sub(r"(Bearer\s+)[A-Za-z0-9_\-\.]+", r"\1[REDACTED]", text)
    # 凭据值本身由上面的 token 替换处理；这里只兜底 Authorization 之外的密钥样式。
    return text


def atomic_write_text(path, text):
    """同目录临时文件 + os.replace 原子替换，避免半写缓存被索引读到。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_json(path, data):
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n")


# ── 配置 ─────────────────────────────────────────────────────


def load_config(env=None):
    """配置解析顺序：环境变量一对 → notion.json；缺任一项即失败（不发匿名请求）。"""
    env = os.environ if env is None else env
    token = (env.get("NOTION_TOKEN") or "").strip()
    database_id = (env.get("NOTION_DATABASE_ID") or "").strip()
    file_data = {}
    source = "env"
    if not (token and database_id):
        config_file = Path(env.get("NOTION_KB_CONFIG") or DEFAULT_CONFIG_FILE)
        if not config_file.is_file():
            raise KbError(
                "缺少 Notion 凭据：请设置环境变量 NOTION_TOKEN 与 NOTION_DATABASE_ID，"
                f"或在 {config_file} 写入 {{\"token\":\"...\",\"database_id\":\"...\"}}。"
                "本工具在缺少凭据时不会发起任何请求。",
                code="missing_config",
                exit_code=EXIT_CONFIG,
            )
        try:
            file_data = json.loads(config_file.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            raise KbError(
                f"notion.json 不是有效 JSON：{config_file}（{type(exc).__name__}）",
                code="invalid_config",
                exit_code=EXIT_CONFIG,
            ) from None
        if not isinstance(file_data, dict):
            raise KbError(f"notion.json 必须是 JSON 对象：{config_file}", code="invalid_config", exit_code=EXIT_CONFIG)
        token = token or str(file_data.get("token") or "").strip()
        database_id = database_id or str(file_data.get("database_id") or "").strip()
        source = "file"
        if not token or not database_id:
            raise KbError(
                f"notion.json 缺少 token 或 database_id：{config_file}",
                code="invalid_config",
                exit_code=EXIT_CONFIG,
            )
    api_base = (env.get("NOTION_API_BASE") or file_data.get("api_base") or DEFAULT_API_BASE).strip().rstrip("/")
    root = resolve_knowledge_root(env)
    cache_dir = root / CACHE_DIRNAME
    return {
        "token": token,
        "database_id": database_id,
        "data_source_id": (env.get("NOTION_DATA_SOURCE_ID") or file_data.get("data_source_id") or "").strip(),
        "api_base": api_base,
        "credential_source": source,
        "root": root,
        "cache_dir": cache_dir,
        "state_path": cache_dir / STATE_FILENAME,
        "index_db": Path(env.get("PI_KNOWLEDGE_DB") or PI_DIR / "knowledge-search" / "index.db"),
        "title_property": (file_data.get("title_property") or "Name").strip(),
        "source_url_property": (file_data.get("source_url_property") or "").strip(),
        "tags_property": (file_data.get("tags_property") or "").strip(),
        "timeout": int(file_data.get("timeout") or 30),
    }


def resolve_knowledge_root(env):
    """知识库根目录：NOTION_KB_ROOT > PI_KNOWLEDGE_DIR 首项 > 工作区 knowledge/。"""
    explicit = (env.get("NOTION_KB_ROOT") or "").strip()
    if explicit:
        return Path(explicit)
    dirs = (env.get("PI_KNOWLEDGE_DIR") or "").strip()
    if dirs:
        first = next((p.strip() for p in dirs.split(";") if p.strip()), "")
        if first:
            return Path(first)
    return WORKSPACE_DIR / "knowledge"


def public_config(config):
    """可输出的配置摘要；不含 token。"""
    return {
        "api_base": config["api_base"],
        "database_id": config["database_id"],
        "credential_source": config["credential_source"],
        "knowledge_root": str(config["root"]),
        "cache_dir": str(config["cache_dir"]),
        "index_db": str(config["index_db"]),
    }


# ── Notion HTTP 客户端 ───────────────────────────────────────


class NotionClient:
    """串行、带限速退避的最小 Notion 客户端（标准库 urllib）。"""

    MAX_RETRIES = 3

    def __init__(self, config, sleep=time.sleep, timeout=None):
        self.config = config
        self.base = config["api_base"]
        self.token = config["token"]
        self.timeout = timeout or config["timeout"]
        self.sleep = sleep

    # 内部：单个请求（含 429 退避）
    def _request(self, method, path, body=None, query=None):
        url = self.base + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Notion-Version": NOTION_VERSION,
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        retries = 0
        while True:
            request = urllib.request.Request(url, data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    status = response.status
                    raw = response.read()
                    retry_after = response.headers.get("Retry-After")
            except urllib.error.HTTPError as exc:
                status = exc.code
                raw = exc.read() or b""
                retry_after = exc.headers.get("Retry-After") if exc.headers else None
                if status == 429 and retries < self.MAX_RETRIES:
                    retries += 1
                    self.sleep(_parse_retry_after(retry_after))
                    continue
                raise self._http_error(method, path, status, raw) from None
            except (urllib.error.URLError, OSError) as exc:
                raise KbError(
                    sanitize(f"无法连接 Notion API（{path}）：{exc}", self.token),
                    code="network_error",
                ) from None
            break
        payload = {}
        if raw:
            try:
                payload = json.loads(raw.decode("utf-8"))
            except ValueError:
                raise KbError(
                    sanitize(f"Notion API 返回非 JSON（{method} {path}，status={status}）", self.token),
                    code="invalid_response",
                ) from None
        return payload

    def _http_error(self, method, path, status, raw):
        detail = ""
        try:
            data = json.loads(raw.decode("utf-8"))
            detail = str(data.get("message") or data.get("code") or "")
        except (ValueError, AttributeError):
            detail = raw.decode("utf-8", "replace")[:300]
        code = "http_error"
        if status in (401, 403):
            code = "unauthorized"
        elif status == 404:
            code = "not_found"
        elif status == 429:
            code = "rate_limited"
        elif status == 400:
            code = "validation_error"
        message = sanitize(
            f"Notion API 请求失败（{method} {path} status={status}）：{detail or '无错误详情'}", self.token
        )
        hint = ""
        if status == 400 and "property" in detail.lower():
            hint = "；请核对 notion.json 的 title_property/source_url_property/tags_property 与数据库属性名一致"
        return KbError(message + hint, code=code, extra={"status": status})

    # 公开接口
    def create_page(self, markdown, title, source_url=None, tags=None):
        properties = {
            self.config["title_property"]: {"title": [{"type": "text", "text": {"content": title}}]},
        }
        if self.config["source_url_property"] and source_url:
            properties[self.config["source_url_property"]] = {"url": source_url}
        if self.config["tags_property"] and tags:
            properties[self.config["tags_property"]] = {"multi_select": [{"name": tag} for tag in tags]}
        # 2026-03-11 起 Notion 用 data_source 承载属性；有 data_source_id 时按它建页（本地实测通过），
        # 否则退回旧的 database_id 写法，保持对老库兼容。
        parent = (
            {"type": "data_source_id", "data_source_id": self.config["data_source_id"]}
            if self.config.get("data_source_id")
            else {"database_id": self.config["database_id"]}
        )
        body = {
            "parent": parent,
            "markdown": markdown,
            "markdown_version": "v2",
            "properties": properties,
        }
        return self._request("POST", "/v1/pages", body=body)

    def get_page(self, page_id):
        return self._request("GET", f"/v1/pages/{page_id}")

    def get_markdown(self, page_id):
        return self._request("GET", f"/v1/pages/{page_id}/markdown", query={"markdown_version": "v2"})

    def patch_markdown(self, page_id, updates):
        # markdown_version 是 PATCH 的请求体参数（只有 GET 用 query）；放错位置会按已弃用的 v1 解析。
        body = {
            "type": "update_content",
            "content_updates": updates,
            "markdown_version": "v2",
        }
        return self._request("PATCH", f"/v1/pages/{page_id}/markdown", body=body)

    def list_pages(self):
        """串行遍历数据库（或数据源）全部页面；分页由 next_cursor 驱动。"""
        if self.config["data_source_id"]:
            path = f"/v1/data_sources/{self.config['data_source_id']}/query"
        else:
            path = f"/v1/databases/{self.config['database_id']}/query"
        cursor = None
        while True:
            body = {"page_size": 100}
            if cursor:
                body["start_cursor"] = cursor
            payload = self._request("POST", path, body=body)
            for page in payload.get("results") or []:
                yield page
            if not payload.get("has_more"):
                return
            cursor = payload.get("next_cursor")
            if not cursor:
                return


def _parse_retry_after(value):
    """Retry-After 可能是秒数或 HTTP 日期；解析失败按 1 秒处理，且不超过 30 秒。"""
    if not value:
        return 1.0
    try:
        seconds = float(str(value).strip())
    except ValueError:
        try:
            from email.utils import parsedate_to_datetime

            target = parsedate_to_datetime(str(value))
            seconds = (target - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError):
            seconds = 1.0
    return min(max(seconds, 0.0), 30.0)


# ── 页面元数据 ───────────────────────────────────────────────


def page_title(page):
    properties = page.get("properties") or {}
    for value in properties.values():
        if isinstance(value, dict) and value.get("type") == "title":
            text = "".join(part.get("plain_text") or "" for part in value.get("title") or [])
            if text.strip():
                return text.strip()
    title = page.get("title")
    if isinstance(title, str) and title.strip():
        return title.strip()
    return "(无标题)"


def page_source_url(page, config=None):
    properties = page.get("properties") or {}
    preferred = (config or {}).get("source_url_property")
    if preferred and isinstance(properties.get(preferred), dict):
        value = properties[preferred].get("url")
        if value:
            return value.strip()
    for value in properties.values():
        if isinstance(value, dict) and value.get("type") == "url" and value.get("url"):
            return str(value["url"]).strip()
    # 页面对象自身的 url 是 Notion 页面地址而不是资料原链，不当作 source_url。
    return None


def page_tags(page, config=None):
    properties = page.get("properties") or {}
    name = (config or {}).get("tags_property")
    if not name or not isinstance(properties.get(name), dict):
        return []
    value = properties[name]
    if value.get("type") == "multi_select":
        return [item.get("name") for item in value.get("multi_select") or [] if item.get("name")]
    return []


# ── source_url 规范化与去重 ───────────────────────────────────


TRACKING_PREFIXES = ("utm_",)


def normalize_source_url(url):
    """唯一键：去 utm_*、去 fragment、host/scheme 小写、去尾斜杠、保留其余查询参数。"""
    text = (url or "").strip()
    if not text:
        raise KbError("source_url 为空，无法去重", code="invalid_url")
    parts = urllib.parse.urlsplit(text)
    if not parts.scheme or not parts.netloc:
        raise KbError(f"source_url 不是绝对 URL：{text}", code="invalid_url")
    query_pairs = [
        (key, value)
        for key, value in urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
        if not key.lower().startswith(TRACKING_PREFIXES)
    ]
    path = parts.path.rstrip("/")
    return urllib.parse.urlunsplit(
        (
            parts.scheme.lower(),
            parts.netloc.lower(),
            path,
            urllib.parse.urlencode(query_pairs),
            "",
        )
    )


def slugify(value, fallback="page"):
    slug = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff._-]+", "-", (value or "").strip())
    slug = re.sub(r"-{2,}", "-", slug).strip("-._")
    if not slug:
        slug = fallback
    return slug[:60]


def page_key(page_id):
    """缓存文件名用的 page_id 前 8 位（去掉 UUID 连字符，避免与 slug 分隔符混淆）。"""
    compact = re.sub(r"[^0-9A-Za-z]", "", str(page_id))
    return compact[:8] or "unknown"


def cache_path_for(config, page_id, title):
    return config["cache_dir"] / f"{slugify(title)}-{page_key(page_id)}.md"


# ── 缓存文档（front matter + 正文） ──────────────────────────


def parse_front_matter(text):
    """只解析单行 key: value（与 knowledge-search.py 的约定一致）。"""
    meta = {}
    body = text
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
        if end is not None:
            for line in lines[1:end]:
                key, sep, value = line.partition(":")
                if sep:
                    meta[key.strip()] = value.strip().strip("\"'")
            body = "\n".join(lines[end + 1 :])
    return meta, body


def build_cache_document(title, tags, page_id, last_edited_time, source_url, markdown):
    def clean(value):
        return re.sub(r"\s+", " ", str(value or "")).strip()

    tag_text = ", ".join(clean(tag) for tag in tags if clean(tag))
    lines = [
        "---",
        f"title: {clean(title)}",
        f"tags: [{tag_text}]" if tag_text else "tags: []",
        "status: 外部收录",
        f"notion_page_id: {clean(page_id)}",
        f"last_edited_time: {clean(last_edited_time)}",
        f"source_url: {clean(source_url)}",
        f"synced_at: {now_iso()}",
        "---",
        "",
        markdown.rstrip() + "\n",
    ]
    return "\n".join(lines)


def read_cache_meta(path):
    try:
        text = Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return {}
    meta, _ = parse_front_matter(text)
    return meta


# ── 状态文件 ─────────────────────────────────────────────────


def load_state(config):
    path = config["state_path"]
    if not path.is_file():
        return {"version": 1, "pages": {}, "source_urls": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        # 状态损坏可重建：缓存与远端仍在，只是需要重新 sync。
        return {"version": 1, "pages": {}, "source_urls": {}, "state_error": "状态文件损坏，已按空状态处理"}
    if not isinstance(data, dict):
        return {"version": 1, "pages": {}, "source_urls": {}}
    data.setdefault("version", 1)
    data.setdefault("pages", {})
    data.setdefault("source_urls", {})
    return data


def save_state(config, state):
    state["version"] = 1
    state["updated_at"] = now_iso()
    atomic_write_json(config["state_path"], state)


def state_record(state, page_id, last_edited_time, source_url, cache_path, title, content_sha256, tags=None):
    normalized = None
    if source_url:
        try:
            normalized = normalize_source_url(source_url)
        except KbError:
            normalized = None
    entry = {
        "last_edited_time": last_edited_time,
        "source_url": source_url,
        "normalized_source_url": normalized,
        "cache": str(Path(cache_path).name) if cache_path else None,
        "title": title,
        "tags": list(tags or []),
        "content_sha256": content_sha256,
    }
    state["pages"][page_id] = entry
    if entry["normalized_source_url"]:
        state["source_urls"][entry["normalized_source_url"]] = page_id
    return entry


def find_state_page_by_url(state, normalized_url):
    page_id = state["source_urls"].get(normalized_url)
    if page_id and page_id in state["pages"]:
        return page_id, state["pages"][page_id]
    for candidate, entry in state["pages"].items():
        if entry.get("normalized_source_url") == normalized_url:
            return candidate, entry
    return None, None


def find_cache_file_by_url(config, normalized_url):
    """状态丢失时的兜底去重：扫缓存 front matter 的 source_url。"""
    cache_dir = config["cache_dir"]
    if not cache_dir.is_dir():
        return None
    for path in sorted(cache_dir.glob("*.md")):
        meta = read_cache_meta(path)
        try:
            if meta.get("source_url") and normalize_source_url(meta["source_url"]) == normalized_url:
                return path
        except KbError:
            continue
    return None


# ── HTML → Markdown ─────────────────────────────────────────


SKIP_TAGS = {
    "script",
    "style",
    "nav",
    "header",
    "footer",
    "aside",
    "noscript",
    "svg",
    "form",
    "button",
    "iframe",
    "template",
    "select",
    "textarea",
}


class _HtmlToMarkdown(HTMLParser):
    """够用的正文抽取：保留标题/段落/列表/引用/代码/链接，丢掉导航与脚本。"""

    def __init__(self, base_url=None):
        super().__init__(convert_charrefs=True)
        self.base_url = base_url
        self.blocks = []
        self.buf = []
        self.row = None
        self.table_rows = 0
        self.skip_depth = 0
        self.pre_depth = 0
        self.pre_buf = []
        self.quote_depth = 0
        self.list_stack = []
        self.heading_level = 0
        self.link = None
        # 行内格式栈记录 (tag, 结束标记)，避免 </code> 与 <strong> 交叉时错位。
        self.format_stack = []
        self.title_parts = []
        self.in_title = False

    # 内部
    def _flush(self):
        text = "".join(self.buf).strip()
        self.buf = []
        text = re.sub(r"[ \t]+", " ", text).replace("\u00a0", " ")
        if not text:
            return
        if self.quote_depth:
            text = "\n".join("> " + line for line in text.splitlines())
        if self.heading_level:
            text = "#" * self.heading_level + " " + text
        if self.row is not None:
            self.row.append(text)
            return
        self.blocks.append(text)

    def _absolute(self, href):
        if not href:
            return ""
        href = href.strip()
        if self.base_url and not urllib.parse.urlsplit(href).scheme:
            return urllib.parse.urljoin(self.base_url, href)
        return href

    # 解析回调
    def handle_starttag(self, tag, attrs):
        attributes = {name.lower(): (value or "") for name, value in attrs}
        if tag in SKIP_TAGS:
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag == "title":
            self.in_title = True
            return
        if tag == "br":
            self._flush()
            return
        if tag == "hr":
            self._flush()
            self.blocks.append("---")
            return
        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self._flush()
            self.heading_level = int(tag[1])
            return
        if tag == "pre":
            self._flush()
            self.pre_depth += 1
            self.pre_buf = []
            return
        if tag == "blockquote":
            self._flush()
            self.quote_depth += 1
            return
        if tag in ("ul", "ol"):
            self._flush()
            self.list_stack.append([tag, 0])
            return
        if tag == "li":
            self._flush()
            if self.list_stack:
                kind, index = self.list_stack[-1]
                self.list_stack[-1][1] = index + 1
                marker = f"{index + 1}." if kind == "ol" else "-"
            else:
                marker = "-"
            self.buf.append(marker + " ")
            return
        if tag == "table":
            self._flush()
            self.table_rows = 0
            return
        if tag == "tr":
            self._flush()
            self.row = []
            return
        if tag in ("td", "th"):
            self._flush()
            return
        if tag == "a":
            self.link = {"start": len(self.buf), "href": self._absolute(attributes.get("href"))}
            return
        if tag == "img":
            alt = attributes.get("alt", "").strip()
            src = self._absolute(attributes.get("src"))
            if src:
                self.buf.append(f"![{alt}]({src})")
            return
        if tag in ("strong", "b"):
            self.buf.append("**")
            self.format_stack.append(("strong", "**"))
            return
        if tag in ("em", "i"):
            self.buf.append("*")
            self.format_stack.append(("em", "*"))
            return
        if tag == "code" and not self.pre_depth:
            self.buf.append("`")
            self.format_stack.append(("code", "`"))
            return
        if tag in ("p", "div", "section", "article", "main", "figure", "figcaption"):
            self._flush()
            return

    def handle_endtag(self, tag):
        if tag in SKIP_TAGS:
            self.skip_depth = max(0, self.skip_depth - 1)
            return
        if self.skip_depth:
            return
        if tag == "title":
            self.in_title = False
            return
        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self._flush()
            self.heading_level = 0
            return
        if tag == "pre":
            self._flush()
            code = "".join(self.pre_buf).strip("\n")
            self.pre_buf = []
            self.pre_depth = max(0, self.pre_depth - 1)
            if code.strip():
                self.blocks.append("```\n" + code.rstrip() + "\n```")
            return
        if tag == "blockquote":
            self._flush()
            self.quote_depth = max(0, self.quote_depth - 1)
            return
        if tag in ("ul", "ol"):
            self._flush()
            if self.list_stack:
                self.list_stack.pop()
            return
        if tag == "li":
            self._flush()
            return
        if tag in ("td", "th"):
            self._flush()
            return
        if tag == "tr":
            self._flush()
            if self.row is not None:
                cells = [cell.replace("\n", " ") for cell in self.row]
                self.blocks.append("| " + " | ".join(cells) + " |")
                if self.table_rows == 0:
                    self.blocks.append("| " + " | ".join("---" for _ in cells) + " |")
                self.table_rows += 1
                self.row = None
            return
        if tag == "table":
            self._flush()
            self.blocks.append("")
            return
        if tag == "a" and self.link is not None:
            label = "".join(self.buf[self.link["start"] :]).strip()
            del self.buf[self.link["start"] :]
            href = self.link["href"]
            self.link = None
            if href:
                self.buf.append(f"[{label or href}]({href})")
            elif label:
                self.buf.append(label)
            return
        if tag in ("strong", "b", "em", "i", "code"):
            # 只关闭栈中确实存在的标记；<pre><code> 不参与行内格式，不能误弹其它标记。
            for index in range(len(self.format_stack) - 1, -1, -1):
                if self.format_stack[index][0] == tag:
                    while len(self.format_stack) > index:
                        self.buf.append(self.format_stack.pop()[1])
                    break
            return
        if tag in ("p", "div", "section", "article", "main", "figure", "figcaption"):
            self._flush()
            return

    def handle_data(self, data):
        if self.skip_depth:
            return
        if self.in_title:
            self.title_parts.append(data)
            return
        if self.pre_depth:
            self.pre_buf.append(data)
            return
        self.buf.append(data)

    # 结果
    def result(self):
        self._flush()
        blocks = [block.strip("\n") for block in self.blocks if block.strip()]
        merged = []
        for block in blocks:
            # 连续的列表项与表格行用单换行，其余块之间留空行。
            if merged and _tight_block(block) and _tight_block(merged[-1]):
                merged[-1] = merged[-1] + "\n" + block
            else:
                merged.append(block)
        text = "\n\n".join(merged)
        text = re.sub(r"\n{3,}", "\n\n", text)
        return text.strip()


def _tight_block(block):
    """列表项或表格行：与相邻同类块之间只用单换行。"""
    return bool(re.match(r"^(?:- |\d+\. |\| )", block or ""))


def html_to_markdown(html, base_url=None):
    """返回 (title, markdown)；不联网，供本地 HTML 文件与抓取共用。"""
    parser = _HtmlToMarkdown(base_url)
    parser.feed(html)
    parser.close()
    title = re.sub(r"\s+", " ", "".join(parser.title_parts)).strip()
    return title, parser.result()


def fetch_html(url, timeout=30):
    """抓取网页正文；不带任何 Notion 凭据。"""
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; work-pi-notion-kb/1.0)",
            "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            charset = response.headers.get_content_charset() or "utf-8"
    except urllib.error.HTTPError as exc:
        raise KbError(f"抓取来源页失败（status={exc.code}）：{url}", code="fetch_error") from None
    except (urllib.error.URLError, OSError) as exc:
        raise KbError(f"抓取来源页失败：{url}（{exc}）", code="fetch_error") from None
    try:
        return raw.decode(charset, "replace")
    except LookupError:
        return raw.decode("utf-8", "replace")


# ── 收录说明（与 knowledge/ 现有两篇风格一致） ──────────────


def compose_notion_markdown(doc):
    title = doc.get("title") or "未命名收录"
    url = doc.get("source_url")
    published = doc.get("published") or ""
    author = doc.get("author") or ""
    if url:
        link = f"[{title}]({url})"
    else:
        link = title
    parts = [
        "> **收录说明（外部资料）**：本文为第三方文章的 Notion 知识库收录副本。",
    ]
    if author:
        parts.append(f"原作者为 {author}。")
    if published:
        parts.append(f"原文发布于 {published}。")
    parts.append(
        f"来源：{link}（收录于 {datetime.now(timezone.utc).strftime('%Y-%m-%d')}）。"
        "版权归原作者，本副本仅供检索与学习；本地缓存位于 `knowledge/notion-cache/`"
        "（不参与博客构建，不随站点发布），真源是对应的 Notion 页面。"
    )
    note = "".join(parts)
    body = (doc.get("body") or "").strip()
    return note + ("\n\n" + body + "\n" if body else "\n")


# ── add 输入解析 ─────────────────────────────────────────────


def load_add_input(args, config):
    """支持 URL / 本地 .md / 本地 .html / --text / stdin 正文。"""
    source = (args.source or "").strip()
    if args.text is not None and source and source != "-":
        raise KbError(
            "同时给出位置参数与 --text 有歧义：正文用 --text，来源链接用 --url 指定",
            code="usage",
        )
    if args.text is not None:
        raw = args.text
        if not raw.strip():
            raise KbError("正文为空：--text 需要非空 Markdown 内容", code="usage")
        title = args.title or ""
        tags = split_tags(args.tags)
        source_url = args.url
        return {"kind": "text", "title": title, "body": raw, "tags": tags, "source_url": source_url}
    if not source or source == "-":
        if sys.stdin is None or sys.stdin.isatty():
            raise KbError("没有输入：给出 URL、本地 .md 路径、`-`（读 stdin）或 --text", code="usage")
        raw = sys.stdin.read()
        if not raw.strip():
            raise KbError("正文为空：从 stdin 读到 0 字节，未创建页面", code="usage")
        return {
            "kind": "stdin",
            "title": args.title or "",
            "body": raw,
            "tags": split_tags(args.tags),
            "source_url": args.url,
        }
    lowered = source.lower()
    if lowered.startswith("http://") or lowered.startswith("https://"):
        html = fetch_html(source, timeout=args.timeout)
        title, markdown = html_to_markdown(html, source)
        return {
            "kind": "url",
            "title": args.title or title or source,
            "body": markdown,
            "tags": split_tags(args.tags),
            "source_url": args.url or source,
        }
    path = Path(source)
    if not path.is_file():
        raise KbError(f"输入既不是 URL 也不是存在的文件：{source}", code="usage")
    text = path.read_text(encoding="utf-8-sig")
    if path.suffix.lower() in (".html", ".htm"):
        title, markdown = html_to_markdown(text, None)
        return {
            "kind": "html-file",
            "title": args.title or title or path.stem,
            "body": markdown,
            "tags": split_tags(args.tags),
            "source_url": args.url,
        }
    meta, body = parse_front_matter(text)
    return {
        "kind": "markdown-file",
        "title": args.title or meta.get("title") or path.stem,
        "body": body,
        "tags": split_tags(args.tags) or parse_tag_list(meta.get("tags")),
        "source_url": args.url or meta.get("source_url") or None,
        "published": meta.get("date") or meta.get("published"),
    }


def split_tags(value):
    if not value:
        return []
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    return [item.strip() for item in str(value).split(",") if item.strip()]


def parse_tag_list(value):
    if not value:
        return []
    return [item.strip().strip("\"'") for item in str(value).strip("[]").split(",") if item.strip()]


# ── 缓存写入 + 索引重建 ─────────────────────────────────────


def purge_duplicate_caches(config, page_id, keep_path=None):
    """删除同一 page_id 的多余缓存文件（页面改名后旧 slug 文件会残留），返回被删文件名。

    front matter 里通常有 notion_page_id；缺失时按文件名尾部的 page_id 前 8 位兜底。
    只有在新缓存写成功之后调用，避免中途失败把仅有的副本删掉。
    """
    cache_dir = config["cache_dir"]
    if not cache_dir.is_dir():
        return []
    keep = Path(keep_path).name if keep_path else None
    key = page_key(page_id)
    removed = []
    for path in sorted(cache_dir.glob("*.md")):
        if keep and path.name == keep:
            continue
        meta = read_cache_meta(path)
        pid = meta.get("notion_page_id")
        if pid:
            same_page = pid == page_id
        else:
            match = re.search(r"-([0-9A-Za-z]{8})\.md$", path.name)
            same_page = bool(match and match.group(1) == key)
        if not same_page:
            continue
        try:
            path.unlink()
            removed.append(path.name)
        except OSError:
            pass
    return removed


def write_cache(config, page_id, title, last_edited_time, source_url, tags, markdown):
    doc = build_cache_document(title, tags, page_id, last_edited_time, source_url, markdown)
    path = cache_path_for(config, page_id, title)
    atomic_write_text(path, doc)
    # 标题变化会换文件名：立刻清掉同 page_id 的旧文件，保证一个页面只有一份缓存。
    purge_duplicate_caches(config, page_id, keep_path=path)
    return path


def reindex(config):
    """调用 knowledge-search.py --reindex；失败只报告，不影响缓存写入。"""
    script = PI_DIR / "scripts" / "knowledge-search.py"
    roots = [str(config["root"]), str(config["cache_dir"])]
    config["cache_dir"].mkdir(parents=True, exist_ok=True)
    args = [sys.executable, str(script), "--db", str(config["index_db"]), "--reindex"]
    for root in roots:
        args.extend(["--root", root])
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=180,
            env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"},
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": f"索引重建未能启动：{type(exc).__name__}", "roots": roots}
    line = (proc.stdout or "").strip().splitlines()
    try:
        payload = json.loads(line[-1]) if line else {}
    except ValueError:
        payload = {}
    if not payload:
        return {
            "ok": False,
            "error": "索引重建未返回有效 JSON",
            "exit_code": proc.returncode,
            "stderr": sanitize((proc.stderr or "")[-300:]),
            "roots": roots,
        }
    payload["roots"] = roots
    return payload


# ── 页面读取辅助 ─────────────────────────────────────────────


def resolve_page_id(client, state, page_id=None, source_url=None):
    if page_id:
        return page_id
    if not source_url:
        raise KbError("需要 --page-id 或 --source-url 指定页面", code="usage")
    normalized = normalize_source_url(source_url)
    found, _entry = find_state_page_by_url(state, normalized)
    if found:
        return found
    for page in client.list_pages():
        if page_source_url(page, client.config) and normalize_source_url(page_source_url(page, client.config)) == normalized:
            return page["id"]
    raise KbError(f"知识库中没有来源为 {source_url} 的页面", code="not_found")


def page_summary(page, config, state):
    page_id = page.get("id") or ""
    entry = state["pages"].get(page_id) or {}
    return {
        "page_id": page_id,
        "title": page_title(page),
        "source_url": page_source_url(page, config),
        "last_edited_time": page.get("last_edited_time"),
        "cache_file": entry.get("cache"),
        "cached": bool(entry.get("cache")),
    }


# ── 子命令 ──────────────────────────────────────────────────


def known_source_url(args):
    """在抓取正文前就能确定的来源 URL（URL 输入或 --url）。"""
    if args.source and re.match(r"^https?://", args.source.strip(), re.I):
        return args.url or args.source.strip()
    return args.url


def find_existing_page(config, client, state, source_url, no_dedupe=False):
    """按规范化 source_url 查已有页；返回 (already_exists 结果或 None, 陈旧记录说明或 None)。

    命中时不覆盖已有页；本地记录指向的页面已不可读时清理该记录并允许重新收录。
    """
    if no_dedupe or not source_url:
        return None, None
    normalized = normalize_source_url(source_url)
    page_id, entry = find_state_page_by_url(state, normalized)
    if not page_id:
        cache_hit = find_cache_file_by_url(config, normalized)
        if cache_hit:
            meta = read_cache_meta(cache_hit)
            page_id = meta.get("notion_page_id") or None
            entry = state["pages"].get(page_id) if page_id else None
    if not page_id:
        return None, None
    try:
        remote_page = client.get_page(page_id)
    except KbError as exc:
        state["pages"].pop(page_id, None)
        if entry and entry.get("normalized_source_url"):
            state["source_urls"].pop(entry["normalized_source_url"], None)
        return None, sanitize(exc.message, config["token"])
    remote_markdown = ""
    warnings = []
    read_error = None
    try:
        payload = client.get_markdown(page_id)
        remote_markdown = payload.get("markdown") or ""
        warnings = payload.get("warnings") or []
    except KbError as exc:
        read_error = exc
    remote_hash = sha256_text(normalize_markdown(remote_markdown)) if remote_markdown else None
    local_hash = (entry or {}).get("content_sha256")
    return {
        "ok": True,
        "status": "already_exists",
        "page_id": page_id,
        "source_url": source_url,
        "normalized_source_url": normalized,
        "last_edited_time": remote_page.get("last_edited_time"),
        "content_sha256": remote_hash,
        "content_hash_changed": None if (not remote_hash or not local_hash) else remote_hash != local_hash,
        "cache_file": (entry or {}).get("cache"),
        "warnings": warnings,
        "read_error": None if read_error is None else sanitize(read_error.message, config["token"]),
        "note": "已存在相同 source_url 的页面，未覆盖；如需修改请用 patch。",
    }, None


def cmd_add(config, args, client):
    state = load_state(config)
    # 先用已知来源去重：命中时连正文都不抓（URL 抓取有外部成本）。
    early_url = known_source_url(args)
    existing, stale_note = find_existing_page(config, client, state, early_url, args.no_dedupe)
    if existing:
        return existing
    doc = load_add_input(args, config)
    source_url = doc.get("source_url")
    normalized = normalize_source_url(source_url) if source_url else None
    # 本地 md 的 front matter 才可能带来与 early_url 不同的来源，这时再查一次。
    if source_url and (not early_url or normalize_source_url(early_url) != normalized):
        existing, extra_stale = find_existing_page(
            config, client, state, source_url, args.no_dedupe
        )
        if existing:
            return existing
        stale_note = stale_note or extra_stale

    markdown = compose_notion_markdown(doc)
    local_hash = sha256_text(normalize_markdown(markdown))
    if args.dry_run:
        return {
            "ok": True,
            "status": "dry_run",
            "title": doc.get("title"),
            "source_url": source_url,
            "normalized_source_url": normalized,
            "markdown_sha256": local_hash,
            "markdown_preview": markdown[:500],
            "would_create": True,
        }

    created = client.create_page(
        markdown,
        title=doc.get("title") or "未命名收录",
        source_url=source_url,
        tags=doc.get("tags") or [],
    )
    page_id = created.get("id")
    if not page_id:
        raise KbError("Notion 建页响应缺少 id", code="invalid_response")

    # 回读校验：以远端 markdown 为真源，hash 一致才算写入成功。
    readback = client.get_markdown(page_id)
    remote_markdown = readback.get("markdown") or ""
    remote_hash = sha256_text(normalize_markdown(remote_markdown))
    # 先比精确 hash；不一致时退回内容签名（容忍 Notion 的 Markdown 结构规范化）
    hash_match = remote_hash == local_hash or content_signature(remote_markdown) == content_signature(markdown)
    warnings = list(created.get("warnings") or []) + list(readback.get("warnings") or [])
    remote_page = client.get_page(page_id)
    last_edited = remote_page.get("last_edited_time") or created.get("last_edited_time")
    title = page_title(remote_page) if remote_page.get("properties") else (doc.get("title") or "未命名收录")
    if title == "(无标题)":
        title = doc.get("title") or "未命名收录"
    tags = page_tags(remote_page, config) or (doc.get("tags") or [])
    cache_path = write_cache(
        config, page_id, title, last_edited, source_url, tags, remote_markdown or markdown
    )
    state_record(state, page_id, last_edited, source_url, cache_path, title, remote_hash, tags=tags)
    save_state(config, state)
    index = reindex(config)
    result = {
        "ok": hash_match,
        "status": "created" if hash_match else "readback_mismatch",
        "page_id": page_id,
        "title": title,
        "source_url": source_url,
        "normalized_source_url": normalized,
        "last_edited_time": last_edited,
        "markdown_sha256": local_hash,
        "readback_sha256": remote_hash,
        "content_hash_match": hash_match,
        "readback_truncated": bool(readback.get("truncated")),
        "warnings": warnings,
        "cache_file": str(cache_path),
        "index": index,
    }
    if stale_note:
        result["stale_local_record"] = stale_note
    if not hash_match:
        raise KbError(
            "回读内容 hash 与写入内容不一致，请用 show 核对页面内容",
            code="readback_mismatch",
            extra={"result": result},
        )
    return result


def cmd_list(config, args, client):
    state = load_state(config)
    pages = []
    for page in client.list_pages():
        pages.append(page_summary(page, config, state))
        if args.limit and len(pages) >= args.limit:
            break
    return {
        "ok": True,
        "count": len(pages),
        "config": public_config(config),
        "pages": pages,
    }


def cmd_show(config, args, client):
    state = load_state(config)
    page_id = resolve_page_id(client, state, args.page_id, args.source_url)
    page = client.get_page(page_id)
    payload = client.get_markdown(page_id)
    markdown = payload.get("markdown") or ""
    entry = state["pages"].get(page_id) or {}
    summary = page_summary(page, config, state)
    summary.update(
        {
            "markdown": markdown[: args.max_chars],
            "markdown_truncated": len(markdown) > args.max_chars or bool(payload.get("truncated")),
            "warnings": payload.get("warnings") or [],
            "unknown_block_ids": payload.get("unknown_block_ids") or [],
            "local_last_edited_time": entry.get("last_edited_time"),
            "drift": bool(entry.get("last_edited_time")) and entry.get("last_edited_time") != page.get("last_edited_time"),
        }
    )
    return {"ok": True, "page": summary}


def cmd_sync(config, args, client):
    state = load_state(config)
    state.setdefault("pages", {})
    remote_ids = set()
    updated = []
    unchanged = []
    failed = []
    renamed = []
    for page in client.list_pages():
        page_id = page.get("id")
        if not page_id:
            continue
        remote_ids.add(page_id)
        remote_time = page.get("last_edited_time")
        entry = state["pages"].get(page_id)
        cache_file = config["cache_dir"] / entry["cache"] if entry and entry.get("cache") else None
        if (
            entry
            and entry.get("last_edited_time") == remote_time
            and cache_file is not None
            and cache_file.is_file()
        ):
            unchanged.append(page_id)
            continue
        if args.limit and len(updated) >= args.limit:
            continue
        try:
            payload = client.get_markdown(page_id)
        except KbError as exc:
            failed.append({"page_id": page_id, "error": sanitize(exc.message, config["token"])})
            continue
        markdown = payload.get("markdown") or ""
        title = page_title(page)
        source_url = page_source_url(page, config) or (entry or {}).get("source_url")
        tags = page_tags(page, config) or parse_tag_list((entry or {}).get("tags"))
        old_cache = (entry or {}).get("cache")
        path = write_cache(config, page_id, title, remote_time, source_url, tags, markdown)
        if old_cache and Path(old_cache).name != path.name:
            # 远端改名 → 缓存换了文件名，旧文件已在 write_cache 内删除，这里留下回执。
            renamed.append({"page_id": page_id, "old_cache": old_cache, "new_cache": path.name})
        state_record(
            state,
            page_id,
            remote_time,
            source_url,
            path,
            title,
            sha256_text(normalize_markdown(markdown)),
            tags=tags,
        )
        updated.append({"page_id": page_id, "cache_file": str(path), "last_edited_time": remote_time})
    # 清理：远端已移出库的页面 → 删除缓存与状态；顺带清掉无主的缓存文件。
    removed = []
    for page_id in list(state["pages"].keys()):
        if page_id in remote_ids:
            continue
        entry = state["pages"].pop(page_id)
        if entry.get("normalized_source_url"):
            state["source_urls"].pop(entry["normalized_source_url"], None)
        if entry.get("cache"):
            target = config["cache_dir"] / entry["cache"]
            try:
                target.unlink()
            except OSError:
                pass
        removed.append(page_id)
    if config["cache_dir"].is_dir():
        for path in sorted(config["cache_dir"].glob("*.md")):
            match = re.search(r"-([0-9A-Za-z]{8})\.md$", path.name)
            if not match:
                continue
            compact = match.group(1)
            if any(re.sub(r"[^0-9A-Za-z]", "", pid)[:8] == compact for pid in remote_ids):
                continue
            try:
                path.unlink()
                removed.append(f"orphan:{path.name}")
            except OSError:
                pass
    # 同一页面的残留缓存一并清掉：state 记录的那份为准（只读页未被本次更新时也要清）。
    for page_id, entry in list(state["pages"].items()):
        if page_id not in remote_ids or not entry.get("cache"):
            continue
        keep = config["cache_dir"] / entry["cache"]
        if not keep.is_file():
            continue
        for name in purge_duplicate_caches(config, page_id, keep_path=keep):
            removed.append(f"duplicate:{name}")
    save_state(config, state)
    index = reindex(config)
    return {
        "ok": not failed,
        "updated": updated,
        "unchanged_count": len(unchanged),
        "unchanged_sample": unchanged[:10],
        "removed": removed,
        "renamed": renamed,
        "failed": failed,
        "index": index,
        "config": public_config(config),
    }


def cmd_patch(config, args, client):
    state = load_state(config)
    page_id = resolve_page_id(client, state, args.page_id, args.source_url)
    page = client.get_page(page_id)
    remote_time = page.get("last_edited_time")
    payload = client.get_markdown(page_id)
    markdown = payload.get("markdown") or ""
    entry = state["pages"].get(page_id) or {}
    local_time = entry.get("last_edited_time")
    conflict = None
    if not args.force:
        if not local_time:
            conflict = "本地没有该页的同步记录，无法确认基线；先 sync 或加 --force"
        elif remote_time and local_time != remote_time:
            conflict = "远端 last_edited_time 已变化，本地缓存不是最新内容；先 sync 或加 --force"
    if conflict:
        return {
            "ok": False,
            "code": "conflict",
            "error": conflict,
            "page_id": page_id,
            "local_last_edited_time": local_time,
            "remote_last_edited_time": remote_time,
            "patched": False,
            "warnings": [],
        }
    occurrences = markdown.count(args.old)
    if occurrences == 0:
        raise KbError(
            "old_str 在远端正文中没有匹配，未写入任何改动；可先用 show 查看最新内容",
            code="no_match",
            extra={"page_id": page_id, "occurrences": 0},
        )
    if occurrences > 1 and not args.all:
        raise KbError(
            f"old_str 命中 {occurrences} 处，无法唯一定位；请扩大上下文或显式加 --all 全部替换",
            code="ambiguous_match",
            extra={"page_id": page_id, "occurrences": occurrences},
        )
    update = {"old_str": args.old, "new_str": args.new}
    if args.all:
        update["replace_all_matches"] = True
    response = client.patch_markdown(page_id, [update])
    warnings = response.get("warnings") or []
    result = {
        "ok": True,
        "status": "patched",
        "page_id": page_id,
        "occurrences": occurrences,
        "replace_all_matches": bool(args.all),
        "warnings": warnings,
        "results": response.get("results") or response.get("content_updates") or [],
    }
    if not args.no_refresh:
        refreshed = client.get_markdown(page_id)
        new_markdown = refreshed.get("markdown") or ""
        new_page = client.get_page(page_id)
        new_time = new_page.get("last_edited_time")
        title = page_title(new_page) if new_page.get("properties") else (entry.get("title") or page_title(page))
        source_url = page_source_url(new_page, config) or entry.get("source_url")
        tags = page_tags(new_page, config) or entry.get("tags") or []
        path = write_cache(config, page_id, title, new_time, source_url, tags, new_markdown)
        state_record(
            state,
            page_id,
            new_time,
            source_url,
            path,
            title,
            sha256_text(normalize_markdown(new_markdown)),
            tags=tags,
        )
        save_state(config, state)
        result["cache_file"] = str(path)
        result["last_edited_time"] = new_time
        result["index"] = reindex(config)
        # 二次校验：改动确实落到了远端正文里。
        result["verified"] = args.new in new_markdown
    return result


def cmd_doctor(config, args, client):
    state = load_state(config)
    report = {
        "missing_source_url": [],
        "duplicate_source_url": [],
        "cache_drift": [],
        "unauthorized_pages": [],
        "dead_links": [],
        "orphan_cache": [],
        "duplicate_cache": [],
    }
    pages = []
    for page in client.list_pages():
        pages.append(page)
        if args.limit and len(pages) >= args.limit:
            break
    by_url = {}
    remote_ids = set()
    for page in pages:
        page_id = page.get("id") or ""
        remote_ids.add(page_id)
        title = page_title(page)
        try:
            source_url = page_source_url(page, config)
        except KbError:
            source_url = None
        if not source_url:
            report["missing_source_url"].append({"page_id": page_id, "title": title})
        else:
            try:
                by_url.setdefault(normalize_source_url(source_url), []).append(
                    {"page_id": page_id, "title": title, "source_url": source_url}
                )
            except KbError:
                report["missing_source_url"].append(
                    {"page_id": page_id, "title": title, "reason": "source_url 不是绝对 URL"}
                )
        # 授权与漂移同时核对：能否读取 markdown，以及缓存基线是否落后。
        entry = state["pages"].get(page_id) or {}
        cache_file = config["cache_dir"] / entry["cache"] if entry.get("cache") else None
        if entry.get("last_edited_time") and entry.get("last_edited_time") != page.get("last_edited_time"):
            report["cache_drift"].append(
                {
                    "page_id": page_id,
                    "title": title,
                    "reason": "last_edited_time 不一致",
                    "local_last_edited_time": entry.get("last_edited_time"),
                    "remote_last_edited_time": page.get("last_edited_time"),
                }
            )
        elif entry.get("cache") and (cache_file is None or not cache_file.is_file()):
            report["cache_drift"].append(
                {"page_id": page_id, "title": title, "reason": "缓存文件缺失", "cache_file": entry.get("cache")}
            )
        elif not entry:
            report["cache_drift"].append(
                {"page_id": page_id, "title": title, "reason": "从未同步到本地缓存"}
            )
        try:
            client.get_markdown(page_id)
        except KbError as exc:
            report["unauthorized_pages"].append(
                {
                    "page_id": page_id,
                    "title": title,
                    "status": exc.extra.get("status"),
                    "error": sanitize(exc.message, config["token"]),
                }
            )
    for normalized, items in by_url.items():
        if len(items) > 1:
            report["duplicate_source_url"].append({"normalized_source_url": normalized, "pages": items})
    # 死链：只报告 HEAD 结果，不做任何写入。
    if not args.skip_links:
        for normalized in sorted(by_url):
            report["dead_links"].append(check_dead_link(normalized, args.link_timeout))
    # 无主缓存：本地有缓存但远端列表里没有对应页面；顺便发现同一 page_id 的多份缓存。
    if config["cache_dir"].is_dir():
        by_page = {}
        for path in sorted(config["cache_dir"].glob("*.md")):
            meta = read_cache_meta(path)
            pid = meta.get("notion_page_id")
            if not pid:
                match_suffix = re.search(r"-([0-9A-Za-z]{8})\.md$", path.name)
                if match_suffix:
                    pid = next(
                        (
                            rid
                            for rid in remote_ids
                            if re.sub(r"[^0-9A-Za-z]", "", rid)[:8] == match_suffix.group(1)
                        ),
                        None,
                    )
            if pid:
                by_page.setdefault(pid, []).append(path)
            if not pid or pid not in remote_ids:
                matched = any(
                    re.sub(r"[^0-9A-Za-z]", "", pid or "")[:8] == re.sub(r"[^0-9A-Za-z]", "", rid)[:8]
                    for rid in remote_ids
                )
                if not matched:
                    report["orphan_cache"].append(
                        {"cache_file": str(path), "notion_page_id": pid, "title": meta.get("title")}
                    )
        # 同一 page_id 多份缓存（典型原因：页面改名后旧缓存未清）会让索引命中陈旧副本。
        for pid, paths in sorted(by_page.items()):
            if len(paths) < 2:
                continue
            report["duplicate_cache"].append(
                {
                    "page_id": pid,
                    "cache_files": [str(path) for path in paths],
                    "reason": "同一 page_id 存在多份缓存，应保留最新一份并删除其余",
                }
            )
    counts = {key: len(value) for key, value in report.items()}
    return {
        "ok": True,
        "checked_pages": len(pages),
        "counts": counts,
        "issue_count": sum(counts.values()),
        "report": report,
        "config": public_config(config),
    }


def check_dead_link(url, timeout):
    """HEAD 检查来源链接；只报告，不跟随写入，也不带凭据。"""
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0 (compatible; work-pi-notion-kb/1.0)"},
        method="HEAD",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = response.status
        return {"source_url": url, "status": status, "dead": status >= 400}
    except urllib.error.HTTPError as exc:
        return {"source_url": url, "status": exc.code, "dead": True}
    except (urllib.error.URLError, OSError) as exc:
        return {"source_url": url, "status": None, "dead": None, "error": str(exc)}


_COMMANDS = {
    "add": cmd_add,
    "list": cmd_list,
    "show": cmd_show,
    "sync": cmd_sync,
    "patch": cmd_patch,
    "doctor": cmd_doctor,
}


def build_parser():
    parser = argparse.ArgumentParser(description="Notion 知识库真源工具（含本地缓存与索引重建）")
    subparsers = parser.add_subparsers(dest="command", required=True)

    add = subparsers.add_parser("add", help="收录 URL / 本地 md / 文本为新页面")
    add.add_argument("source", nargs="?", help="URL、本地 .md/.html 路径或 -（stdin）")
    add.add_argument("--text", help="直接给出 Markdown 正文（无需 stdin）")
    add.add_argument("--title")
    add.add_argument("--tags", help="逗号分隔标签")
    add.add_argument("--url", dest="url", help="为 md/text 输入显式指定来源 URL（去重键）")
    add.add_argument("--dry-run", action="store_true", help="只生成元数据，不写 Notion")
    add.add_argument("--no-dedupe", action="store_true", help="跳过 source_url 去重检查")
    add.add_argument("--timeout", type=int, default=30)

    listing = subparsers.add_parser("list", help="列出知识库页面")
    listing.add_argument("--limit", type=int, default=50)

    show = subparsers.add_parser("show", help="读取页面 markdown 与缓存状态")
    show.add_argument("--page-id")
    show.add_argument("--source-url")
    show.add_argument("--max-chars", type=int, default=4000)

    sync = subparsers.add_parser("sync", help="按 last_edited_time 增量同步缓存并清理")
    sync.add_argument("--limit", type=int, default=0, help="本次最多更新多少页（0=不限）")

    patch = subparsers.add_parser("patch", help="定点替换页面正文片段")
    patch.add_argument("--page-id")
    patch.add_argument("--source-url")
    patch.add_argument("--old", required=True, help="必须唯一匹配的原文片段")
    patch.add_argument("--new", required=True, help="替换后的文本")
    patch.add_argument("--all", action="store_true", help="允许替换全部匹配")
    patch.add_argument("--force", action="store_true", help="跳过 last_edited_time 冲突检查")
    patch.add_argument("--no-refresh", action="store_true", help="写入后不刷新本地缓存")

    doctor = subparsers.add_parser("doctor", help="检查去重键、漂移、权限与死链")
    doctor.add_argument("--limit", type=int, default=50)
    doctor.add_argument("--skip-links", action="store_true", help="跳过 HEAD 死链检查")
    doctor.add_argument("--link-timeout", type=float, default=10.0)
    return parser


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8")
    args = build_parser().parse_args(argv)
    try:
        config = load_config()
        client = NotionClient(config)
        result = _COMMANDS[args.command](config, args, client)
    except KbError as exc:
        payload = {"ok": False, "code": exc.code, "error": sanitize(exc.message, locals().get("config", {}).get("token"))}
        payload.update(exc.extra)
        print(json.dumps(payload, ensure_ascii=False))
        return exc.exit_code
    except Exception as exc:  # 兜底：不让 traceback 混进 JSON 契约
        print(
            json.dumps(
                {"ok": False, "code": "internal_error", "error": f"{type(exc).__name__}: {exc}"},
                ensure_ascii=False,
            )
        )
        return EXIT_ERROR
    print(json.dumps(result, ensure_ascii=False))
    if result.get("code") == "conflict":
        return EXIT_CONFLICT
    return EXIT_OK if result.get("ok") else EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
