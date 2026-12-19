import { egoBrowserPolicy } from './ego-browser-policy.ts';
import { fileURLToPath } from 'node:url';
import {browserTaskDatabase} from './browser-task-fence.mjs';
export function browserWorkerInstructions(identity: {task_id:string;run_id:string}, finite=false): string {
  const script=fileURLToPath(new URL('../scripts/ego-task-binding.mjs',import.meta.url));
  const kind=/^\d+$/.test(identity.task_id)&&identity.run_id===`legacy-${identity.task_id}`?'legacy':/:(coder|reviewer)$/.test(identity.run_id)?'goal':'delegation';
  const database=browserTaskDatabase(kind);
  const quote=(s:string)=>`'${s.replace(/'/g,"'\\''")}'`;
  return egoBrowserPolicy + `\n当前浏览器任务身份 ${JSON.stringify(identity)}。Worker 不使用主会话 ego_task_binding 工具：把 operation、task_id、run_id、token、space_id 写入 UTF-8 请求 JSON，以 node ${quote(script)} '<请求绝对路径>' --task-kind ${kind} --task-db ${quote(database)} 调用登记入口。先 reserve，仅 mayCreate=true 时用返回 space_name 创建一次官方 TaskSpace，立即 bind 登记返回编号；否则 listTaskSpaces 核对原 id/name，按 id 恢复，交还后经用户确认 takeOverTaskSpace(id)。不能用名字恢复被人工接管的空间。intent/needs_reconciliation 且无编号时核对唯一原名，无法确认暂停，不能新建。创建或登记回执未知用 unknown 保存，不重试创建。任务结束不删除登记。将编号和产物路径保存在当前 task/run 的执行证据中，不把浏览器结果当成业务验收。\n` +
    (finite ? '有限 Worker 遇到需要人工接管时按既有协议写明需人工处理及原空间编号，不声明 goal_complete，不因交还盲目重跑。\n' : '');

}
