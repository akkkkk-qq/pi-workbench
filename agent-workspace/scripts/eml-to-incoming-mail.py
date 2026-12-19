"""Bounded, offline EML -> IncomingMail JSON normalizer and atomic publisher.

This module uses only the Python standard library.  It performs no network or
credential access and never writes attachment payloads.  Mail content is
untrusted data; this program only parses and serializes it.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import quopri
import re
import secrets
import stat
import sys
from datetime import timezone
from email import policy
from email.message import Message
from email.parser import BytesParser
from email.utils import getaddresses, parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

MAX_RAW_BYTES = 5_000_000
MAX_HEADER_BYTES = 256_000
MAX_HEADER_COUNT = 500
MAX_SINGLE_HEADER_CHARS = 16_000
MAX_MIME_PARTS = 200
MAX_MIME_DEPTH = 20
MAX_ATTACHMENTS = 100
MAX_ADDRESSES = 200
MAX_REFERENCES = 200
MAX_TEXT_CHARS = 1_000_000
MAX_HTML_CHARS = 1_000_000
MAX_JSON_BYTES = 2_000_000  # MailStore.importInbox rejects files larger than this.
MAX_FIELD_CHARS = 2_000
MAX_ATTACHMENT_NAME_CHARS = 512
MAX_CONTENT_TYPE_CHARS = 255
MESSAGE_ID = re.compile(r"^<[^<>\s@]+@[^<>\s@]+>$")
MESSAGE_ID_TOKEN = re.compile(r"<[^<>\s@]+@[^<>\s@]+>")
MAILBOX = re.compile(r"^[^\s@]+@[^\s@]+$")


class NormalizationError(ValueError):
    """The EML cannot safely be represented by the bounded v1 contract."""


class PublishConflict(FileExistsError):
    """The deterministic target exists with different content."""


class _SafeHTMLText(HTMLParser):
    BLOCKS = {"address", "article", "br", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "p", "pre", "section", "table", "tr"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.hidden_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        del attrs
        if tag.lower() in {"script", "style", "template", "noscript"}:
            self.hidden_depth += 1
        elif not self.hidden_depth and tag.lower() in self.BLOCKS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in {"script", "style", "template", "noscript"} and self.hidden_depth:
            self.hidden_depth -= 1
        elif not self.hidden_depth and tag.lower() in self.BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self.hidden_depth:
            self.parts.append(data)

    def text(self) -> str:
        lines = [" ".join(line.split()) for line in "".join(self.parts).splitlines()]
        return "\n".join(line for line in lines if line).strip()


def _clean(value: object, limit: int, field: str) -> str:
    text = str(value or "").replace("\x00", "").strip()
    if len(text) > limit:
        raise NormalizationError(f"{field} exceeds {limit} characters")
    return text


def _decoded_payload(part: Message) -> bytes:
    transfer = (part.get("Content-Transfer-Encoding") or "").strip().lower()
    encoded = part.get_payload(decode=False)
    if isinstance(encoded, list):
        raise NormalizationError("nested message payload is not a scalar MIME part")
    encoded_bytes = encoded if isinstance(encoded, bytes) else str(encoded or "").encode("ascii", "surrogateescape")
    if transfer == "base64":
        compact = re.sub(rb"\s+", b"", encoded_bytes)
        try:
            base64.b64decode(compact, validate=True)
        except (ValueError, base64.binascii.Error) as exc:
            raise NormalizationError("malformed base64 MIME payload") from exc
    elif transfer not in {"", "7bit", "8bit", "binary", "quoted-printable"}:
        raise NormalizationError("unsupported Content-Transfer-Encoding")
    try:
        if transfer == "quoted-printable":
            return quopri.decodestring(encoded_bytes)
        return part.get_payload(decode=True) or encoded_bytes
    except Exception as exc:
        raise NormalizationError("malformed MIME payload") from exc


def _decode_text(part: Message) -> str:
    raw = _decoded_payload(part)
    charset = part.get_content_charset() or "utf-8"
    try:
        return raw.decode(charset, "replace").replace("\x00", "")
    except LookupError:
        return raw.decode("utf-8", "replace").replace("\x00", "")


def _headers_within_limits(message: Message) -> None:
    count = 0
    total = 0
    stack = [message]
    while stack:
        part = stack.pop()
        if part.defects:
            raise NormalizationError(f"malformed MIME part: {type(part.defects[0]).__name__}")
        for key, value in part.raw_items():
            count += 1
            length = len(key.encode("utf-8", "replace")) + len(value.encode("utf-8", "replace"))
            total += length
            if len(value) > MAX_SINGLE_HEADER_CHARS:
                raise NormalizationError("single MIME header exceeds limit")
        if count > MAX_HEADER_COUNT or total > MAX_HEADER_BYTES:
            raise NormalizationError("MIME headers exceed limit")
        payload = part.get_payload(decode=False)
        if part.get_content_type().lower() != "message/rfc822" and part.is_multipart() and isinstance(payload, list):
            stack.extend(payload)


def _addresses(message: Message, field: str) -> list[str]:
    values = [address.replace("\x00", "").strip() for _, address in getaddresses(message.get_all(field, [])) if address.strip()]
    if len(values) > MAX_ADDRESSES:
        raise NormalizationError(f"{field} has too many addresses")
    if any(len(value) > MAX_FIELD_CHARS for value in values):
        raise NormalizationError(f"{field} address exceeds limit")
    return values


def _attachment(part: Message, payload_size: int) -> dict[str, Any]:
    name = _clean(part.get_filename() or "unnamed", MAX_ATTACHMENT_NAME_CHARS, "attachment name") or "unnamed"
    result: dict[str, Any] = {
        "name": name,
        "contentType": _clean(part.get_content_type(), MAX_CONTENT_TYPE_CHARS, "attachment content type"),
        "size": payload_size,
    }
    content_id = _clean(part.get("Content-ID"), MAX_FIELD_CHARS, "attachment Content-ID")
    if content_id:
        result["contentId"] = content_id
    return result


def _content(message: Message) -> tuple[str, str, list[dict[str, Any]]]:
    plain: list[str] = []
    html: list[str] = []
    attachments: list[dict[str, Any]] = []
    part_count = 0

    def visit(part: Message, depth: int) -> None:
        nonlocal part_count
        part_count += 1
        if part_count > MAX_MIME_PARTS:
            raise NormalizationError("too many MIME parts")
        if depth > MAX_MIME_DEPTH:
            raise NormalizationError("MIME nesting exceeds limit")
        payload = part.get_payload(decode=False)
        content_type = part.get_content_type().lower()
        if content_type == "message/rfc822":
            if len(attachments) >= MAX_ATTACHMENTS:
                raise NormalizationError("too many attachments")
            # Treat attached messages as opaque metadata.  Do not recursively expose
            # their body or attachments as content for the enclosing mail.
            payload_size = sum(len(item.as_bytes(policy=policy.default)) for item in payload) if isinstance(payload, list) else len(_decoded_payload(part))
            attachments.append(_attachment(part, payload_size))
            return
        if part.is_multipart():
            if not isinstance(payload, list):
                raise NormalizationError("malformed multipart MIME payload")
            for child in payload:
                visit(child, depth + 1)
            return

        disposition = part.get_content_disposition()
        filename = part.get_filename()
        is_attachment = disposition == "attachment" or filename is not None or content_type not in {"text/plain", "text/html"}
        raw = _decoded_payload(part)
        if is_attachment:
            if len(attachments) >= MAX_ATTACHMENTS:
                raise NormalizationError("too many attachments")
            attachments.append(_attachment(part, len(raw)))
            return
        text = _decode_text(part)
        target = plain if content_type == "text/plain" else html
        target.append(text)
        joined_length = sum(len(item) for item in target) + max(0, len(target) - 1) * 2
        limit = MAX_TEXT_CHARS if target is plain else MAX_HTML_CHARS
        if joined_length > limit:
            raise NormalizationError(f"{content_type} content exceeds limit")

    visit(message, 0)
    html_text = "\n\n".join(html)
    text = "\n\n".join(plain)
    if not text and html_text:
        parser = _SafeHTMLText()
        try:
            parser.feed(html_text)
            parser.close()
        except Exception as exc:
            raise NormalizationError("malformed HTML body") from exc
        text = parser.text()
        if len(text) > MAX_TEXT_CHARS:
            raise NormalizationError("HTML text extraction exceeds limit")
    return text, html_text, attachments


def stable_mail_id(mailbox: str, message_id: str) -> str:
    """Match createHash(JSON.stringify([mailbox.trim(), messageId.trim()])) in src/mail.ts."""
    identity = json.dumps([mailbox.strip(), message_id.strip()], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()


def normalize_eml(raw: bytes, mailbox: str, expected_sha256: str | None = None) -> tuple[dict[str, Any], str]:
    if not raw:
        raise NormalizationError("EML is empty")
    if len(raw) > MAX_RAW_BYTES:
        raise NormalizationError(f"raw EML exceeds {MAX_RAW_BYTES} bytes")
    raw_sha256 = hashlib.sha256(raw).hexdigest()
    if expected_sha256 is not None:
        expected = expected_sha256.strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise NormalizationError("expected SHA-256 must be 64 hexadecimal characters")
        if not secrets.compare_digest(raw_sha256, expected):
            raise NormalizationError("raw EML SHA-256 mismatch")

    canonical_mailbox = mailbox.strip().lower()
    if not MAILBOX.fullmatch(canonical_mailbox) or len(canonical_mailbox) > MAX_FIELD_CHARS:
        raise NormalizationError("target mailbox is invalid")
    try:
        message = BytesParser(policy=policy.default).parsebytes(raw)
    except Exception as exc:
        raise NormalizationError("malformed EML") from exc
    if message.defects:
        raise NormalizationError(f"malformed EML: {type(message.defects[0]).__name__}")
    _headers_within_limits(message)

    message_id = _clean(message.get("Message-ID"), MAX_FIELD_CHARS, "Message-ID")
    if not MESSAGE_ID.fullmatch(message_id):
        message_id = f"eml-sha256:{raw_sha256}"
    sender = _clean(message.get("From"), MAX_FIELD_CHARS, "From")
    if not sender:
        raise NormalizationError("From header is required")
    subject = _clean(message.get("Subject"), MAX_FIELD_CHARS, "Subject")
    raw_date = message.get("Date")
    try:
        date = parsedate_to_datetime(str(raw_date)) if raw_date else None
    except (TypeError, ValueError, OverflowError) as exc:
        raise NormalizationError("Date header is invalid") from exc
    if date is None or date.tzinfo is None:
        raise NormalizationError("Date header with timezone is required")
    date_text = date.astimezone(timezone.utc).isoformat()

    text, html, attachments = _content(message)
    in_reply_tokens = MESSAGE_ID_TOKEN.findall(str(message.get("In-Reply-To") or ""))
    reference_tokens = MESSAGE_ID_TOKEN.findall(str(message.get("References") or ""))
    if len(reference_tokens) > MAX_REFERENCES:
        raise NormalizationError("References has too many message IDs")

    record: dict[str, Any] = {
        "mailbox": canonical_mailbox,
        "messageId": message_id,
        "from": sender,
        "subject": subject,
        "date": date_text,
        "text": text,
        "to": _addresses(message, "To"),
        "cc": _addresses(message, "Cc"),
    }
    if in_reply_tokens:
        record["inReplyTo"] = in_reply_tokens[0]
    if reference_tokens:
        record["references"] = reference_tokens
    if html:
        record["html"] = html
    if attachments:
        record["attachments"] = attachments

    encoded = encode_record(record)
    if len(encoded) >= MAX_JSON_BYTES and "html" in record:
        del record["html"]
        encoded = encode_record(record)
    if len(encoded) >= MAX_JSON_BYTES:
        raise NormalizationError(f"normalized JSON must be smaller than {MAX_JSON_BYTES} bytes")
    return record, raw_sha256


def encode_record(record: dict[str, Any]) -> bytes:
    return json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _existing_matches(path: Path, content: bytes) -> bool:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(info.st_mode) or path.is_symlink():
        raise PublishConflict(f"target exists and is not a regular file: {path.name}")
    if info.st_size != len(content) or path.read_bytes() != content:
        raise PublishConflict(f"target exists with different content: {path.name}")
    return True


def publish_record(record: dict[str, Any], inbox: Path) -> tuple[Path, bool]:
    """Durably write a same-volume temp file and publish without replacement.

    A hard-link creation is the portable no-replace atomic directory operation used
    here.  The temporary link is then removed; importInbox only scans ``*.json``.
    """
    content = encode_record(record)
    if len(content) >= MAX_JSON_BYTES:
        raise NormalizationError(f"normalized JSON must be smaller than {MAX_JSON_BYTES} bytes")
    inbox.mkdir(parents=True, exist_ok=True)
    if inbox.is_symlink() or not inbox.is_dir():
        raise NormalizationError("Inbox must be a real local directory")
    name = stable_mail_id(str(record["mailbox"]), str(record["messageId"])) + ".json"
    target = inbox / name
    if _existing_matches(target, content):
        return target, True

    temp = inbox / f".{name}.{secrets.token_hex(8)}.tmp"
    fd: int | None = None
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as stream:
            fd = None
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temp, target)
        except FileExistsError:
            if _existing_matches(target, content):
                return target, True
            raise PublishConflict(f"target exists with different content: {target.name}")
        return target, False
    finally:
        if fd is not None:
            os.close(fd)
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def normalize_and_publish(eml: Path, inbox: Path, mailbox: str, expected_sha256: str | None = None) -> dict[str, Any]:
    try:
        size = eml.stat().st_size
    except OSError as exc:
        raise NormalizationError("EML cannot be read") from exc
    if not eml.is_file() or eml.is_symlink():
        raise NormalizationError("EML must be a regular local file")
    if size > MAX_RAW_BYTES:
        raise NormalizationError(f"raw EML exceeds {MAX_RAW_BYTES} bytes")
    raw = eml.read_bytes()
    if len(raw) != size:
        raise NormalizationError("EML changed while being read")
    record, raw_sha256 = normalize_eml(raw, mailbox, expected_sha256)
    target, idempotent = publish_record(record, inbox)
    return {
        "ok": True,
        "path": str(target),
        "mailId": stable_mail_id(record["mailbox"], record["messageId"]),
        "messageId": record["messageId"],
        "rawSha256": raw_sha256,
        "idempotent": idempotent,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Offline bounded EML to IncomingMail JSON publisher")
    parser.add_argument("--eml", required=True, type=Path)
    parser.add_argument("--inbox", required=True, type=Path)
    parser.add_argument("--mailbox", required=True)
    parser.add_argument("--expected-sha256")
    args = parser.parse_args()
    try:
        result = normalize_and_publish(args.eml, args.inbox, args.mailbox, args.expected_sha256)
    except (NormalizationError, PublishConflict, OSError) as exc:
        result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        print(json.dumps(result, ensure_ascii=False))
        return 1
    except Exception as exc:
        # Unexpected parser failures remain machine-readable without echoing EML data.
        result = {"ok": False, "error": f"{type(exc).__name__}: malformed input"}
        print(json.dumps(result, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
