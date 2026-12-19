// Worker-runnable result self-check.
//
// The worker owns its result JSON: this entry point only validates and reports the
// exact field errors, so a still-running worker can correct itself before exiting.
// It never writes, never sends, and never turns a report file or exit code into
// success. Usage:
//   node src/check-result.mjs <run phase dir>
// The phase dir is the one holding `request.json` (and `baseline.json` for coder).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDeliveryArtifacts } from './delivery-contract.mjs';
import { formatContractErrors, normalizeBusiness, validateArtifacts, validateBusiness } from './result-contract.mjs';

function fail(message) {
  process.stdout.write(`${message}\n`);
  process.exit(1);
}

const dir = process.argv[2];
if (!dir) {
  process.stdout.write('用法：node src/check-result.mjs <运行阶段目录>（该目录需含 request.json）\n');
  process.exit(2);
}
const requestPath = join(dir, 'request.json');
if (!existsSync(requestPath)) fail(`找不到 ${requestPath}：这不是一次运行的阶段目录`);
let spec;
try { spec = JSON.parse(readFileSync(requestPath, 'utf8')); }
catch (error) { fail(`request.json 无法解析：${error.message}`); }
const phase = 'coder';
const businessPath = spec.businessPath ?? join(dir, 'coder-result.json');
if (!existsSync(businessPath)) {
  fail(`结果校验未通过：\n- 结果文件尚未写入：${businessPath}\n- 仅退出码 0 或已写报告都不算完成，请先写入结果 JSON`);
}
let business;
try { business = JSON.parse(readFileSync(businessPath, 'utf8')); }
catch (error) { fail(`结果校验未通过：\n- 结果文件不是有效 JSON：${error.message}`); }
// 与 supervisor 共用同一份归一规则：数组形式的 summary 按行合并，不因为表述方式拒绝。
business = normalizeBusiness(business);

const shape = validateBusiness(phase, business, { taskId: spec.taskId, runId: spec.runId });
if (shape.declined) {
  // 声明无法完成属于合法结果，不应让执行者卡在“格式错误”上反复改写。
  // 但这不是成功提示：监督器会把它记为失败收据，目标不会被判定达成。
  process.stdout.write(`结果校验通过（执行者声明无法完成，类别 ${shape.declined.reason}）：${businessPath}\n`
    + `- 原因：${shape.declined.error}\n`
    + '- 监督器会按失败收据记录，请直接结束，不要改写为 goal_complete。\n');
  process.exit(0);
}
const errors = [...shape.errors];
let artifacts = [];
if (shape.ok) {
  const files = validateArtifacts('coder', business, { cwd: spec.cwd, dir, baselineFile: join(dir, 'baseline.json'), inherited: spec.inherited });
  errors.push(...files.errors);
  artifacts = files.artifacts;
  // The declared Telegram delivery file is part of the contract: the same structured rule
  // runs here, in the supervisor and at the delivery end (`delivery-contract.mjs`).
  const delivery = checkDeliveryArtifacts(spec.delivery, artifacts);
  if (!delivery.ok) errors.push(`交付文件（${delivery.code}）：${delivery.detail}`);
}
if (errors.length) fail(`结果校验未通过（${errors.length} 项）：\n${formatContractErrors(errors)}`);
const artifactLine = artifacts.length
  ? `\n产物：${artifacts.map(item => `${item.path} (${item.size} B, ${item.sha256.slice(0, 12)}…)`).join('、')}`
  : '';
process.stdout.write(`结果校验通过：${businessPath}（阶段 ${phase}，run ${spec.runId}）${artifactLine}\n`);
