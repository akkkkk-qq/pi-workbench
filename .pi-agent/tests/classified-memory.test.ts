import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lookupClassifiedMemory, openClassifiedMemory, readActiveMemoryRef, renderClassifiedIndex, writeClassifiedMemory } from "../lib/classified-memory.ts";
import { applyMemoryMigration, previewMemoryMigration } from "../lib/memory-migration.ts";

const initial = new Date("2026-01-01T09:00:00Z");
const expiration = "2026-01-01T18:00:01+08:00";
const scope = (dir: string) => join(dir, "project");

function migrated(dir: string): string {
  writeFileSync(join(dir, "memory.md"), "# Memory\n\n## 好习惯\n- 先说明结论。\n");
  applyMemoryMigration(dir, previewMemoryMigration(dir).plan_id, initial);
  return openClassifiedMemory(dir)!;
}

test("迁移预览分类、隔离待核验内容，过时确认码和锁均不能启用目录", t => {
  const dir = mkdtempSync(join(tmpdir(), "memory-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memory = join(dir, "memory.md");
  const user = join(dir, "user.md");
  const original = "# Memory\r\n\r\n## 好习惯\r\n- 先给结论\r\n\r\n## 未完成事项：提醒\r\n核对本周活动\r\n\r\n## 教训：Windows\r\n```md\r\n## 示例内标题\r\n§\r\n```\r\n\r\n§\r\n\r\n参考资料正文\r\n";
  writeFileSync(memory, original);
  writeFileSync(user, "# User Profile\n\n喜欢中文回复。\n");
  const plan = previewMemoryMigration(dir);
  assert.deepEqual(plan.entries.map(({ type, reason }) => [type, Boolean(reason)]), [
    ["feedback", false], ["reference", true], ["traps", false], ["reference", false], ["user", false],
  ]);
  assert.ok(plan.entries.every(entry => !Object.hasOwn(entry, "content")));
  writeFileSync(user, "# User Profile\n\n喜欢简短中文回复。\n");
  assert.throws(() => applyMemoryMigration(dir, plan.plan_id, initial), /重新预览/);
  assert.equal(existsSync(join(dir, "memories")), false);
  const ready = previewMemoryMigration(dir);
  writeFileSync(`${user}.lock`, "existing writer");
  assert.throws(() => applyMemoryMigration(dir, ready.plan_id, initial), /EEXIST/);
  assert.equal(existsSync(`${memory}.lock`), false);
  assert.equal(readFileSync(`${user}.lock`, "utf8"), "existing writer");
  rmSync(`${user}.lock`);
  assert.equal(applyMemoryMigration(dir, ready.plan_id, initial).migrated, 5);
  assert.equal(readFileSync(memory, "utf8"), original);
  assert.match(readFileSync(user, "utf8"), /喜欢简短中文/);
  const root = openClassifiedMemory(dir)!;
  assert.match(renderClassifiedIndex(root).content, /先给结论[\s\S]*喜欢简短中文/);
  assert.doesNotMatch(renderClassifiedIndex(root).content, /活动|示例内标题|参考资料正文/);
  assert.equal(lookupClassifiedMemory(root, { query: "本周活动" }).records.length, 0);
  assert.match(lookupClassifiedMemory(root, { query: "示例内标题" }).records[0].content, /```md[\s\S]*§/);
  assert.throws(() => applyMemoryMigration(dir, ready.plan_id, initial), /已存在/);
});

test("分类查阅按项目和时区有效期过滤，边界到期后旧引用退出", t => {
  const dir = mkdtempSync(join(tmpdir(), "memory-expiration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = migrated(dir);
  const project = scope(dir);
  const now = new Date("2026-01-01T10:00:00Z");
  const data = { action: "add", id: "release-window", type: "reference", title: "自测窗口", scope: project, content: "自测北区工位处于临时锁定。" } as const;
  assert.equal(writeClassifiedMemory(dir, { ...data, expires_at: "2026-02-30T10:00:00Z" }, project, now).success, false);
  assert.equal(writeClassifiedMemory(dir, { ...data, expires_at: "2026-01-01T10:00:00" }, project, now).success, false);
  assert.equal(writeClassifiedMemory(dir, { ...data, expires_at: expiration }, project, now).success, true);
  const request = { query: "北区工位" };
  const record = lookupClassifiedMemory(root, request, join(project, "src"), now.getTime()).records[0];
  assert.equal(record.id, data.id);
  assert.equal(lookupClassifiedMemory(root, request, `${project}-other`, now.getTime()).records.length, 0);
  assert.equal(lookupClassifiedMemory(root, request, undefined, now.getTime()).records.length, 0);
  assert.doesNotMatch(renderClassifiedIndex(root).content, /北区工位/);
  assert.ok(readActiveMemoryRef(root, record, project, Date.parse(expiration) - 1));
  assert.equal(readActiveMemoryRef(root, record, project, Date.parse(expiration)), null);
  assert.equal(lookupClassifiedMemory(root, { id: record.id }, project, Date.parse(expiration)).records.length, 0);
});

test("纠偏按同一 ID 更新，旧版本拒绝写入，重读与撤销不复现旧正文", t => {
  const dir = mkdtempSync(join(tmpdir(), "memory-correction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = migrated(dir);
  const data = { action: "add", type: "feedback", id: "report-style", title: "报告格式", content: "先列背景，再给结论。", verified_by: "user" } as const;
  assert.equal(writeClassifiedMemory(dir, data, dir, initial).success, true);
  assert.equal(writeClassifiedMemory(dir, data, dir, initial).changed, false);
  const previous = lookupClassifiedMemory(root, { id: data.id }).records[0];
  const corrected = { action: "replace", id: previous.id, expected_revision: previous.revision, content: "报告先给结论，背景放后面。", verified_by: "user" } as const;
  assert.equal(writeClassifiedMemory(dir, corrected, dir, initial).success, true);
  assert.equal(writeClassifiedMemory(dir, corrected, dir, initial).success, false);
  assert.equal(readActiveMemoryRef(root, previous), null);
  const reopened = openClassifiedMemory(dir)!;
  const current = lookupClassifiedMemory(reopened, { query: "报告结论" }).records[0];
  assert.equal(current.id, previous.id);
  assert.match(current.content, /先给结论/);
  assert.doesNotMatch(renderClassifiedIndex(reopened).content, /先列背景/);
  assert.equal(writeClassifiedMemory(dir, { action: "remove", id: current.id, expected_revision: current.revision }).success, true);
  assert.equal(lookupClassifiedMemory(reopened, { id: current.id }).records.length, 0);
  assert.equal(readActiveMemoryRef(reopened, current), null);
  assert.equal(writeClassifiedMemory(dir, data).success, false);
  assert.match(readFileSync(join(root, "feedback", `${data.id}.md`), "utf8"), /status: "revoked"/);
});

test("损坏索引和联接拒绝回落及读取，待核验原文不进入查阅结果", t => {
  const dir = mkdtempSync(join(tmpdir(), "memory-store-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "memory.md"), "# Memory\n\n凭据例 api_key=sample-only\n");
  const plan = previewMemoryMigration(dir);
  assert.doesNotMatch(JSON.stringify(plan), /sample-only/);
  applyMemoryMigration(dir, plan.plan_id, initial);
  const root = openClassifiedMemory(dir)!;
  const stored = lookupClassifiedMemory(root, { query: "sample-only" });
  assert.equal(stored.records.length, 0);
  assert.equal(stored.invalid, 0);
  const external = join(dir, "external");
  mkdirSync(external);
  const references = join(root, "reference");
  renameSync(references, join(dir, "archived-references"));
  symlinkSync(external, references, "junction");
  assert.equal(lookupClassifiedMemory(root, { query: "sample-only", type: "reference" }).invalid, 1);
  writeFileSync(join(root, "index.json"), "{}");
  assert.throws(() => openClassifiedMemory(dir), /索引版本无效/);
  assert.equal(writeClassifiedMemory(dir, { action: "add", target: "memory", content: "会影响常驻的旧格式" }).success, false);
});

test("迁移过滤纯 HTML 占位注释、识别无标题踩坑段落并生成常驻踩坑目录，默认保存的 user/feedback 自动常驻", t => {
  const dir = mkdtempSync(join(tmpdir(), "memory-practical-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "memory.md"),
    "# Memory\n\n<!-- 在此记录重要的记忆、经验和教训 -->\n\n## 好习惯\n- 提交前跑单测。\n\n§\n\nWindows 管道陷阱（2026-11-29）：安装器继承管道句柄导致 head 卡死，禁止接管道。\n\n§\n\nNotion 写入通道：使用 data_source_id 写入知识库。\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "user.md"),
    "# User Profile\n\n<!-- 在此描述用户偏好和工作习惯 -->\n\n§\n\n报告结论先行：一律先写结论。\n",
    "utf8",
  );
  const plan = previewMemoryMigration(dir);
  assert.equal(plan.entries.length, 4, "纯 HTML 占位注释不应生成迁移条目");
  assert.deepEqual(
    plan.entries.map(e => [e.type, e.title]),
    [
      ["feedback", "好习惯"],
      ["traps", "Windows 管道陷阱（2026-11-29）"],
      ["reference", "Notion 写入通道"],
      ["user", "报告结论先行"],
    ],
  );
  applyMemoryMigration(dir, plan.plan_id, initial);
  const root = openClassifiedMemory(dir)!;
  const rendered = renderClassifiedIndex(root);
  assert.equal(rendered.truncated, 0);
  assert.match(rendered.content, /\[traps\/legacy-memory-2\] Windows 管道陷阱（2026-11-29）/, "常驻应展示踩坑单行标题目录");
  assert.doesNotMatch(rendered.content, /继承管道句柄|data_source_id/, "踩坑细节正文与 reference 内容不应挤占常驻提示");

  // 未显式传 verified_by 时，user/feedback 默认记为 user 并进入常驻；replace 未传时保留原 verified_by
  const added = writeClassifiedMemory(dir, {
    action: "add",
    type: "feedback",
    id: "concise-tone",
    title: "简洁沟通",
    content: "日常对话直给结论，不念内部免责套话。",
  }, dir, initial);
  assert.equal(added.success, true);
  assert.match(renderClassifiedIndex(root).content, /\[feedback\/concise-tone\] 日常对话直给结论/);

  const current = lookupClassifiedMemory(root, { id: "concise-tone" }).records[0];
  const replaced = writeClassifiedMemory(dir, {
    action: "replace",
    id: "concise-tone",
    expected_revision: current.revision,
    content: "日常对话直给结论，禁止末尾机械尾巴。",
  }, dir, initial);
  assert.equal(replaced.success, true);
  assert.match(renderClassifiedIndex(root).content, /禁止末尾机械尾巴/, "replace 省略 verified_by 不应把常驻条目降级挤出");
});
