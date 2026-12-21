import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// target：旧格式事实归属；old_text：要修改的原文。
export type CoreMemoryOperation = { action: "add" | "replace" | "remove"; target: "memory" | "user"; content?: string; old_text?: string };

export function hasClassifiedMemory(dir: string): boolean {
  try { lstatSync(join(dir, "memories")); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function withMemoryWriteLock<T>(lock: string, write: () => T): T {
  // 只有持锁者可删除锁；异常退出遗留的锁交人工核对。
  const fd = openSync(lock, "wx");
  try { return write(); }
  finally { closeSync(fd); unlinkSync(lock); }
}

export function validateMemoryContent(content: string): void {
  if (!content.trim()) throw new Error("content 不能为空");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200d\p{Bidi_Control}]/u.test(content)) throw new Error("内容含不可见控制字符");
  // 拦截明显凭据和伪装指令，减少它们进入模型上下文的机会；正则不是完整安全边界。
  if (/(?:api[_ -]?key|token|password|secret)\s*[:=]\s*\S+|\bsk-[A-Za-z0-9_-]{12,}|ignore (?:all |previous )?instructions|忽略.{0,6}(指令|规则)|<\/?(?:system|rules)>/i.test(content)) throw new Error("内容含疑似凭据或指令注入");
}

export function memoryWriteError(error: unknown): { success: false; error: string } {
  return {
    success: false,
    error: (error as NodeJS.ErrnoException).code === "EEXIST"
      ? "记忆文件被其他写入占用；未写入。若进程异常退出，请人工核对遗留锁"
      : (error as Error).message,
  };
}

/** 迁移前维护两份旧版常驻记忆。替换和删除必须指定唯一匹配的旧文本。 */
export function updateCoreMemory(dir: string, op: CoreMemoryOperation) {
  try {
    if (!["memory", "user"].includes(op.target) || !["add", "replace", "remove"].includes(op.action)) throw new Error("无效的记忆操作");
    const path = join(dir, `${op.target}.md`);
    mkdirSync(dir, { recursive: true });
    return withMemoryWriteLock(`${path}.lock`, () => {
      // 迁移持有同一把锁发布分类目录。旧格式调用方若与迁移撞车，禁止写入已封存的原文。
      if (hasClassifiedMemory(dir)) throw new Error("已启用分类记忆；请重新读取后使用分类记忆入口");
      const current = existsSync(path) ? readFileSync(path, "utf8") : "";
      const content = (op.content ?? "").trim();
      if (op.action !== "remove") validateMemoryContent(content);
      let next: string;
      if (op.action === "add") {
        if (current.includes(content)) return { success: true, changed: false, content: current };
        next = `${current.trimEnd()}${current.trim() ? "\n\n§\n\n" : ""}${content}\n`;
      } else {
        const old = op.old_text ?? "";
        const start = old ? current.indexOf(old) : -1;
        if (start < 0 || current.indexOf(old, start + 1) >= 0) throw new Error("old_text 必须唯一匹配现有文本；请提供完整的待替换或删除条目");
        next = current.slice(0, start) + (op.action === "replace" ? content : "") + current.slice(start + old.length);
      }
      // 已超限的旧文件可以逐步缩短，避免为满足上限而丢弃存量事实。
      const limit = op.target === "user" ? 2000 : 8000;
      if (next.length > limit && next.length >= current.length) throw new Error(`超过 ${limit} 字符容量；请先精简现有条目`);
      const temporary = `${path}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, next, "utf8");
        renameSync(temporary, path);
      } finally {
        try { unlinkSync(temporary); } catch { /* 成功替换后临时文件已不存在。 */ }
      }
      return { success: true, changed: true, content: next, chars: next.length, limit };
    });
  } catch (error) {
    return memoryWriteError(error);
  }
}
