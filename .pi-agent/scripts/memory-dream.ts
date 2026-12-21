import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyMemoryDream, createMemoryDream, rollbackMemoryDream } from "../lib/memory-dream.ts";

try {
  const { values } = parseArgs({ options: {
    dir: { type: "string" }, workspace: { type: "string" }, item: { type: "string" },
    apply: { type: "string" }, rollback: { type: "string" },
  } });
  const apply = values.apply !== undefined;
  const rollback = values.rollback !== undefined;
  if (!values.dir?.trim() || (apply && rollback) ||
      ((apply || rollback) ? !values.item?.trim() || values.workspace !== undefined : !values.workspace?.trim() || values.item !== undefined)) {
    throw new Error("用法：memory-dream.ts --dir <Pi 目录> --workspace <仓库根目录>，或 --dir <Pi 目录> (--apply|--rollback) <提案 ID> --item <条目 ID>");
  }
  const dir = resolve(values.dir);
  const result = apply ? applyMemoryDream(dir, values.apply!, values.item!) : rollback ? rollbackMemoryDream(dir, values.rollback!, values.item!) :
    createMemoryDream(dir, resolve(values.workspace!));
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
