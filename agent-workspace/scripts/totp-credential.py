"""本机 TOTP（验证器 6 位码）凭据：用当前 Windows 用户的 DPAPI 加密保存密钥。

用途：把某个账号的 TOTP 第二因素密钥一次性存入本机，之后由本脚本按需生成
当前 6 位码，供主 Pi 在 ego 浏览器里代填。密钥不以明文出现在磁盘、日志或聊天中；
密文只能由当前 Windows 用户解密。

只处理标准 TOTP（Authenticator 类，RFC 6238）：base32 密钥、默认 6 位、30 秒、
HMAC-SHA1，也接受 otpauth:// URI 里的 digits/period/algorithm。

常用命令（secret 输入不显示、不回显）：
  python totp-credential.py init --label gmail-main
  python totp-credential.py status --label gmail-main
  python totp-credential.py code --label gmail-main            # 打印当前码
  python totp-credential.py code --label gmail-main --out C:/path/code.txt
  python totp-credential.py delete --label gmail-main
  python totp-credential.py verify                             # 用 RFC 测试向量自检
"""
import argparse
import base64
import ctypes
import getpass
import hashlib
import hmac
import json
import os
import struct
import sys
import tempfile
import time
import urllib.parse
from ctypes import wintypes
from pathlib import Path

DEFAULT_DIR = Path(__file__).resolve().parents[2] / ".pi-agent-joye" / "credentials"


class Blob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


def protect(text: str) -> str:
    raw = text.encode("utf-8")
    buf = ctypes.create_string_buffer(raw)
    source = Blob(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte)))
    target = Blob()
    if not ctypes.windll.crypt32.CryptProtectData(
        ctypes.byref(source), "TOTP credential", None, None, None, 0, ctypes.byref(target)
    ):
        raise ctypes.WinError()
    try:
        return base64.b64encode(ctypes.string_at(target.pbData, target.cbData)).decode()
    finally:
        ctypes.windll.kernel32.LocalFree(target.pbData)


def unprotect(encoded: str) -> str:
    raw = base64.b64decode(encoded)
    buf = ctypes.create_string_buffer(raw)
    source = Blob(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte)))
    target = Blob()
    if not ctypes.windll.crypt32.CryptUnprotectData(
        ctypes.byref(source), None, None, None, None, 0, ctypes.byref(target)
    ):
        # 典型原因：换了 Windows 用户，或文件来自另一台机器。
        raise ctypes.WinError()
    try:
        return ctypes.string_at(target.pbData, target.cbData).decode("utf-8")
    finally:
        ctypes.windll.kernel32.LocalFree(target.pbData)


def atomic_write(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(value, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def check_label(label: str) -> str:
    cleaned = (label or "").strip()
    if not cleaned or any(ch in cleaned for ch in "\\/:*?\"<>|"):
        raise ValueError("label 不能为空，且不能包含路径分隔符或 Windows 非法字符")
    return cleaned


def credential_path(label: str, directory: str | None) -> Path:
    base = Path(directory).expanduser() if directory else DEFAULT_DIR
    return base / f"totp-{check_label(label)}.json"


def parse_secret(value: str) -> dict:
    """接受纯 base32 密钥或 otpauth:// URI，返回规范化参数。"""
    text = (value or "").strip()
    if not text:
        raise ValueError("密钥不能为空")
    params = {"secret": text, "digits": 6, "period": 30, "algorithm": "SHA1", "issuer": "", "account": ""}
    if text.lower().startswith("otpauth://"):
        parsed = urllib.parse.urlparse(text)
        if parsed.scheme != "otpauth" or parsed.netloc != "totp":
            raise ValueError("只支持 otpauth://totp/... 形式")
        query = urllib.parse.parse_qs(parsed.query)
        params["secret"] = (query.get("secret") or [""])[0].strip()
        params["issuer"] = (query.get("issuer") or [""])[0]
        params["algorithm"] = (query.get("algorithm") or ["SHA1"])[0].upper()
        try:
            params["digits"] = int((query.get("digits") or ["6"])[0])
            params["period"] = int((query.get("period") or ["30"])[0])
        except ValueError as exc:
            raise ValueError("otpauth URI 的 digits/period 不是整数") from exc
        label_raw = urllib.parse.unquote(parsed.path.lstrip("/"))
        params["account"] = label_raw.split(":", 1)[-1]
        if not params["issuer"] and ":" in label_raw:
            params["issuer"] = label_raw.split(":", 1)[0]
    # 规范化：去掉空格和 padding，转大写，便于校验
    normalized = params["secret"].replace(" ", "").replace("=", "").upper()
    if not normalized:
        raise ValueError("密钥不能为空")
    base64.b32decode(normalized + "=" * ((8 - len(normalized) % 8) % 8))
    params["secret"] = normalized
    if params["digits"] < 6 or params["digits"] > 10:
        raise ValueError("digits 必须在 6 到 10 之间")
    if params["period"] <= 0:
        raise ValueError("period 必须大于 0")
    return params


def totp_code(secret_b32: str, digits: int = 6, period: int = 30, algorithm: str = "SHA1", at: float | None = None) -> str:
    normalized = secret_b32.replace(" ", "").replace("=", "").upper()
    key = base64.b32decode(normalized + "=" * ((8 - len(normalized) % 8) % 8))
    epoch = int((time.time() if at is None else at) // period)
    msg = struct.pack(">Q", epoch)
    digest = hmac.new(key, msg, getattr(hashlib, algorithm.lower())).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(value % (10**digits)).zfill(digits)


def load(path: Path) -> dict:
    if not path.exists():
        raise FileNotFoundError(f"没有找到 TOTP 凭据：{path}")
    data = json.loads(path.read_text("utf-8"))
    data["secret"] = unprotect(data["protectedSecret"])
    return data


def cmd_init(args) -> None:
    path = credential_path(args.label, args.dir)
    if path.exists() and not args.force:
        raise SystemExit(f"凭据已存在：{path}（确需覆盖请加 --force）")
    raw = getpass.getpass("TOTP 密钥或 otpauth:// URI（输入不显示）: ").strip()
    params = parse_secret(raw)
    if args.issuer:
        params["issuer"] = args.issuer
    if args.account:
        params["account"] = args.account
    # 立刻用当前时间算一次码，确认密钥可用（只显示是否成功，不显示码）
    totp_code(params["secret"], params["digits"], params["period"], params["algorithm"])
    record = {
        "version": 1,
        "label": args.label,
        "issuer": params["issuer"],
        "account": params["account"],
        "digits": params["digits"],
        "period": params["period"],
        "algorithm": params["algorithm"],
        "protectedSecret": protect(params["secret"]),
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    atomic_write(path, record)
    print(f"TOTP 凭据已用 Windows DPAPI 加密保存：{path}")


def cmd_status(args) -> None:
    path = credential_path(args.label, args.dir)
    if not path.exists():
        print(json.dumps({"configured": False, "path": str(path)}, ensure_ascii=False))
        return
    data = json.loads(path.read_text("utf-8"))
    print(
        json.dumps(
            {
                "configured": bool(data.get("protectedSecret")),
                "label": data.get("label"),
                "issuer": data.get("issuer"),
                "account": data.get("account"),
                "digits": data.get("digits"),
                "period": data.get("period"),
                "algorithm": data.get("algorithm"),
                "createdAt": data.get("createdAt"),
                "path": str(path),
            },
            ensure_ascii=False,
        )
    )


def cmd_delete(args) -> None:
    path = credential_path(args.label, args.dir)
    if path.exists():
        path.unlink()
        print(f"已删除 TOTP 凭据：{path}")
    else:
        print(f"没有找到凭据，无需删除：{path}")


def cmd_code(args) -> None:
    data = load(credential_path(args.label, args.dir))
    code = totp_code(data["secret"], data.get("digits", 6), data.get("period", 30), data.get("algorithm", "SHA1"), args.at)
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(code, encoding="utf-8")
        try:
            os.chmod(out, 0o600)
        except OSError:
            pass
        print(str(out))
    else:
        print(code)


def cmd_verify(_args) -> None:
    # RFC 6238 附录 B 的 SHA1 测试向量（8 位）
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    cases = [
        (59, "94287082"),
        (1111111109, "07081804"),
        (1111111111, "14050471"),
        (1234567890, "89005924"),
        (2000000000, "69279037"),
        (20000000000, "65353130"),
    ]
    for at, expected in cases:
        actual = totp_code(secret, 8, 30, "SHA1", at)
        if actual != expected:
            raise SystemExit(f"自检失败：at={at} 期望 {expected} 实际 {actual}")
    print("TOTP 自检通过（RFC 6238 SHA1 测试向量）")


def main() -> None:
    parser = argparse.ArgumentParser(description="本机 TOTP 凭据（DPAPI 加密）")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, func in (("init", cmd_init), ("status", cmd_status), ("delete", cmd_delete), ("code", cmd_code)):
        p = sub.add_parser(name)
        p.add_argument("--label", required=True, help="凭据名，例如 gmail-main")
        p.add_argument("--dir", help="凭据目录，默认 .pi-agent-joye/credentials")
        if name == "init":
            p.add_argument("--issuer", help="可选：发行方名称")
            p.add_argument("--account", help="可选：账号标识")
            p.add_argument("--force", action="store_true", help="覆盖已存在凭据")
        if name == "code":
            p.add_argument("--at", type=float, help="可选：指定 Unix 秒，便于测试")
            p.add_argument("--out", help="把码写入该文件（权限 600），不在标准输出打印")
        p.set_defaults(func=func)
    p_verify = sub.add_parser("verify")
    p_verify.set_defaults(func=cmd_verify)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
