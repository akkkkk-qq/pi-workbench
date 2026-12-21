import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateCoreMemory } from "../lib/core-memory.ts";

test("常驻记忆保留旧内容，重复与容量拒绝不破坏文件；可替换删除", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-memory-"));
  const path = join(dir, "user.md");
  try {
    writeFileSync(path, "# 已有资料\n用户喜欢中文。\n");
    const add = { action: "add", target: "user", content: "用户喜欢深色主题。" } as const;
    assert.equal(updateCoreMemory(dir, add).success, true);
    const saved = readFileSync(path, "utf8");
    assert.match(saved, /已有资料/);
    assert.equal(updateCoreMemory(dir, add).changed, false);
    assert.equal(updateCoreMemory(dir, { ...add, content: "x".repeat(2001) }).success, false);
    assert.equal(readFileSync(path, "utf8"), saved);
    assert.equal(updateCoreMemory(dir, { action: "replace", target: "user", old_text: "用户喜欢深色主题。", content: "用户喜欢浅色主题。" }).success, true);
    assert.equal(updateCoreMemory(dir, { action: "remove", target: "user", old_text: "用户喜欢浅色主题。" }).success, true);
    assert.doesNotMatch(readFileSync(path, "utf8"), /主题/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("常驻记忆拒绝占用、歧义修改和疑似凭据；失败保留原文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-memory-"));
  const path = join(dir, "memory.md");
  try {
    writeFileSync(path, "重复\n重复\n");
    assert.equal(updateCoreMemory(dir, { action: "remove", target: "memory", old_text: "重复" }).success, false);
    assert.equal(updateCoreMemory(dir, { action: "add", target: "memory", content: "api_key=secret-value" }).success, false);
    writeFileSync(`${path}.lock`, "existing-owner");
    assert.equal(updateCoreMemory(dir, { action: "add", target: "memory", content: "环境约定" }).success, false);
    assert.equal(readFileSync(`${path}.lock`, "utf8"), "existing-owner");
    assert.equal(readFileSync(path, "utf8"), "重复\n重复\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
