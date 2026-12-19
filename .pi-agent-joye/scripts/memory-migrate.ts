import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyMemoryMigration, previewMemoryMigration } from "../lib/memory-migration.ts";

try {
  const { values } = parseArgs({ options: { dir: { type: "string" }, apply: { type: "string" } } });
  if (!values.dir?.trim()) throw new Error("用法：node memory-migrate.ts --dir <Pi 配置目录> [--apply <plan_id>]");
  const dir = resolve(values.dir);
  const result = values.apply === undefined ? previewMemoryMigration(dir) : applyMemoryMigration(dir, values.apply);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
