import "./workspace-deps.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

test("真实工具入口检索本地 Markdown 知识库并返回可定位来源", async () => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevKnowledgeDir = process.env.PI_KNOWLEDGE_DIR;
  const tempRoot = mkdtempSync(join(tmpdir(), "work-pi-knowledge-ext-"));
  const knowledgeDir = join(tempRoot, "knowledge");
  mkdirSync(knowledgeDir, { recursive: true });
  writeFileSync(
    join(knowledgeDir, "hermes-agent-memory-architecture.md"),
    [
      "---",
      "title: Hermes Agent 记忆架构笔记",
      "source: https://example.com/articles/hermes-agent-memory",
      "---",
      "",
      "# Hermes Agent 记忆架构",
      "",
      "会话开始时对核心记忆快照执行冻结（freeze），避免运行中途频繁改写系统提示导致前缀缓存失效。",
      "",
      "来源：https://example.com/articles/hermes-agent-memory",
      "",
    ].join("\n"),
    "utf8",
  );

  try {
    process.env.PI_CODING_AGENT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
    process.env.PI_KNOWLEDGE_DIR = knowledgeDir;
    const { default: extension } = await import("../extensions/knowledge-search.ts");
    let tool: any;
    extension({ registerTool(value: any) { tool = value; } } as any);
    assert.equal(tool.name, "knowledge_search");
    const response = await tool.execute("test", { query: "Hermes 冻结", limit: 2 });
    assert.equal(response.isError, false);
    assert.match(response.content[0].text, /hermes-agent-memory-architecture\.md/);
    assert.match(response.content[0].text, /冻结/);
    assert.match(response.content[0].text, /lineStart/);
    assert.match(response.content[0].text, /https:\/\/example\.com\/articles\/hermes-agent-memory/);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevKnowledgeDir === undefined) delete process.env.PI_KNOWLEDGE_DIR;
    else process.env.PI_KNOWLEDGE_DIR = prevKnowledgeDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
