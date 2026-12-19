// print-memory-status.ts — 以真实代码路径渲染 /memory-status 输出（不发任何 Telegram 消息）。
// 加载真实扩展 pi-session-search.ts（mock pi API 捕获命令），直接调用 memory-status handler。
// 用法: PI_CODING_AGENT_DIR=<dir> tsx .pi-agent-joye/tests/print-memory-status.ts
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function main() {
  const PI_AGENT = dirname(dirname(fileURLToPath(import.meta.url)));

  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: () => undefined,
    registerCommand: (name: string, opts: any) => commands.set(name, opts),
    on: () => undefined,
  };

  const notes: string[] = [];
  const mod = await import(pathToFileURL(join(PI_AGENT, "extensions", "pi-session-search.ts")).href);
  await mod.default(pi);
  await commands.get("memory-status").handler("", { ui: { notify: (m: string) => notes.push(m) } });
  process.stdout.write(notes.join("\n---\n") + "\n");
}

void main();
