// /pi_logs 的日志尾部读取与脱敏：只验证纯函数与磁盘契约，不启动进程、不碰真实日志。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
  DEFAULT_LOG_FILE_NAME,
  PiControl,
  clipText,
  readLogTail,
  redactLogText,
  resolveWorkbenchLogPath,
  resolveWorkspaceRoot,
} from "../src/pi-control.ts";

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-logs-"));
}

test("日志回复包含实际正文并隐藏每条认证凭据", () => {
  const root = freshDir();
  try {
    const path = resolveWorkbenchLogPath({ workspaceRoot: root });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "服务已启动\nAuthorization: Bearer fake_first_12345\nAuthorization: Bearer fake_second_67890\n");
    const control = new PiControl({ agentDir: root, background: false, workspaceRoot: root, env: {} });
    const reply = control.logsText();
    assert.ok(reply.includes("服务已启动"), "回复必须包含读取到的日志正文");
    assert.ok(!reply.includes("[object Object]"));
    assert.ok(!reply.includes("fake_first_12345"));
    assert.ok(!reply.includes("fake_second_67890"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("默认日志目录从模块位置定位到工作区根目录", () => {
  const root = join(tmpdir(), "pi workspace");
  const moduleUrl = pathToFileURL(join(root, "agent-workspace", "src", "pi-control.ts")).href;
  assert.equal(resolveWorkspaceRoot(moduleUrl), root);
  const actualRoot = fileURLToPath(new URL("../../", import.meta.url));
  assert.equal(resolveWorkbenchLogPath(), join(actualRoot, ".runtime", "logs", DEFAULT_LOG_FILE_NAME));
});

test("脱敏覆盖多条认证头与单双引号配置和命令行值", () => {
  const cases = [
    "Authorization: Bearer fake_first_12345\nAuthorization: Bearer fake_second_67890",
    "Authorization: Basic ZmFrZTpwYXNzd29yZA==\nAuthorization: Basic ZmFrZTphbm90aGVy",
    "token='fake single secret'",
    'password="fake double secret"',
    '"token": "fake json secret"',
    "'token': 'fake object secret'",
    "pi --token 'fake cli single secret' 已启动",
    'pi --api-key="fake cli double secret" 已启动',
  ];
  for (const raw of cases) {
    const { text } = redactLogText(raw);
    assert.ok(!text.includes("fake"), `凭据不得残留：${text}`);
    assert.ok(!text.includes("ZmFrZT"), `Basic 凭据不得残留：${text}`);
    assert.ok(!text.includes("secret"), `带空格的凭据必须完整遮蔽：${text}`);
    assert.ok(text.includes("<已隐藏>"));
  }
});

test("日志文件不存在时返回 missing，不抛错", () => {
  const dir = freshDir();
  try {
    const result = readLogTail(join(dir, "nope.log"));
    assert.equal(result.kind, "missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("空文件返回 empty 而不是空文本", () => {
  const dir = freshDir();
  try {
    const path = join(dir, "empty.log");
    writeFileSync(path, "");
    const result = readLogTail(path);
    assert.equal(result.kind, "empty");
    assert.equal((result as { sizeBytes: number }).sizeBytes, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("只读尾部：超过行数上限时保留最后 N 行", () => {
  const dir = freshDir();
  try {
    const path = join(dir, "many.log");
    writeFileSync(path, Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n") + "\n");
    const result = readLogTail(path, { maxLines: 25 });
    assert.equal(result.kind, "text");
    if (result.kind !== "text") return;
    const lines = result.text.split("\n");
    assert.equal(lines.length, 25);
    assert.equal(lines[lines.length - 1], "line-99");
    assert.equal(lines[0], "line-75");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("大文件不被整读：字节上限生效且标记 truncatedHead", () => {
  const dir = freshDir();
  try {
    const path = join(dir, "big.log");
    // 每行 100 字节、共 5000 行 = 500KB，远超 64KB 上限。
    writeFileSync(path, Array.from({ length: 5000 }, (_, i) => `${i}`.padStart(4, "0") + "x".repeat(96)).join("\n") + "\n");
    const result = readLogTail(path, { maxLines: 25, maxBytes: 64 * 1024 });
    assert.equal(result.kind, "text");
    if (result.kind !== "text") return;
    assert.equal(result.truncatedHead, true);
    // 尾部 25 行必须是最新的那些，且首行不是被截断的半行。
    assert.equal(result.text.split("\n").length, 25);
    assert.match(result.text.split("\n")[24], /^4999x+$/);
    // 每一行都必须是完整的 100 字符行，证明没有把半行留下。
    for (const line of result.text.split("\n")) assert.equal(line.length, 100);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CRLF 换行同样按行切分", () => {
  const dir = freshDir();
  try {
    const path = join(dir, "crlf.log");
    writeFileSync(path, "a\r\nb\r\nc\r\n");
    const result = readLogTail(path, { maxLines: 25 });
    assert.equal(result.kind, "text");
    if (result.kind !== "text") return;
    assert.equal(result.text, "a\nb\nc");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("脱敏：bot token、sk- 密钥、Bearer、URL 内嵌凭据都被遮蔽", () => {
  const raw = [
    "token 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw 已加载",
    "api key sk-abcdefghijklmnopqrstuvwxyz012345",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "连接 postgres://user:secretpw@localhost:5432/db",
    "password=hunter2",
  ].join("\n");
  const { text, redactedCount } = redactLogText(raw);
  assert.ok(redactedCount >= 5, `应至少遮蔽 5 处，实际 ${redactedCount}`);
  assert.ok(!text.includes("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"), "bot token 不应残留");
  assert.ok(!text.includes("abcdefghijklmnopqrstuvwxyz012345"), "sk- 密钥不应残留");
  assert.ok(!text.includes("eyJhbGciOiJIUzI1NiJ9.payload.sig"), "Bearer 凭据不应残留");
  assert.ok(!text.includes("secretpw"), "URL 密码不应残留");
  assert.ok(!text.includes("hunter2"), "password 值不应残留");
  // 可辨认前缀应保留，便于定位是哪个配置出错。
  assert.match(text, /123456789:<已隐藏>/);
});

test("脱敏不误伤普通日志文本", () => {
  const raw = "服务已启动，端口 3425，处理 12 个请求，耗时 340ms\n任务完成：goal-abc";
  const { text, redactedCount } = redactLogText(raw);
  assert.equal(redactedCount, 0);
  assert.equal(text, raw);
});

test("脱敏：下划线开头的变量名与 CLI 空格写法也要遮蔽", () => {
  // 以下两条来自审查发现的实际漏洞：环境变量名以下划线开头时，
  // 旧的 key 正则首字符不允许下划线，导致整条凭据原样留下。
  const cases = [
    "TELEGRAM_BOT_TOKEN=123456:AAHsecretsecretsecretsecretsecret",
    "_API_KEY=abcdefghijklmnop1234",
    "命令行: pi --token abcdef1234567890 已启动",
    "命令行: pi --api-key=xyzxyzxyzxyz 已启动",
  ];
  for (const raw of cases) {
    const { text } = redactLogText(raw);
    // 断言"凭据本体不再出现"，而不是只数遮蔽次数——那才是真正的安全性质。
    assert.ok(!text.includes("AAHsecretsecretsecretsecretsecret"), `token 残留：${text}`);
    assert.ok(!text.includes("abcdefghijklmnop1234"), `_API_KEY 残留：${text}`);
    assert.ok(!text.includes("abcdef1234567890"), `--token 残留：${text}`);
    assert.ok(!text.includes("xyzxyzxyzxyz"), `--api-key 残留：${text}`);
  }
});

test("clipText 截断且不切坏代理对（emoji）", () => {
  const emoji = "😀"; // 代理对，长度 2
  const text = "a".repeat(9) + emoji;
  const clipped = clipText(text, 10);
  assert.equal(clipped.truncated, true);
  // 不能把 emoji 切成孤立的高位代理。
  assert.equal(clipped.text, "a".repeat(9));
  const noCut = clipText("short", 100);
  assert.equal(noCut.truncated, false);
  assert.equal(noCut.text, "short");
});

test("日志路径只接受纯文件名，不能逃出约定目录", () => {
  const root = "C:\\work\\pi";
  const logDir = join(root, ".runtime", "logs");
  try {
    const normal = resolveWorkbenchLogPath({ workspaceRoot: root });
    assert.equal(normal, join(logDir, DEFAULT_LOG_FILE_NAME));

    // 路径穿越：结果必须严格落在约定目录的正下方，且不得含任何上跳成分。
    // 断言写成"父目录恰好是 logDir"，而不是原来的 or 分支——后者恒真，什么也没证明。
    const evil = resolveWorkbenchLogPath({ workspaceRoot: root, logFile: "..\\..\\Windows\\System32\\config\\SAM" });
    assert.equal(dirname(evil), logDir, `必须留在约定目录内：${evil}`);
    assert.ok(!evil.includes(".."), `不得包含上跳成分：${evil}`);
    assert.equal(basename(evil), "SAM", `应压回纯文件名：${evil}`);

    // 绝对路径同样必须被压回约定目录。
    const abs = resolveWorkbenchLogPath({ workspaceRoot: root, logFile: "C:\\Windows\\win.ini" });
    assert.equal(dirname(abs), logDir, `绝对路径必须被压回约定目录：${abs}`);
    assert.equal(basename(abs), "win.ini");

    // 空/非法文件名回落到默认名，而不是变成空串或目录本身。
    assert.equal(basename(resolveWorkbenchLogPath({ workspaceRoot: root, logFile: "" })), DEFAULT_LOG_FILE_NAME);
    assert.equal(basename(resolveWorkbenchLogPath({ workspaceRoot: root, logFile: "..." })), DEFAULT_LOG_FILE_NAME);
  } catch (error) {
    assert.fail(`路径解析不应抛错：${String(error)}`);
  }
});
