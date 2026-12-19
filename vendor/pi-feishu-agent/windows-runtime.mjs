// Windows 只使用工作台解析器选出的 Pi，避免 npm shim 或 WSL 启动入口。
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
export const workspace = fileURLToPath(new URL('../../', import.meta.url));
export const agentDirectory = process.env.PI_CODING_AGENT_DIR || join(workspace, '.pi-agent-joye');
export const dataDirectory = process.env.PI_FEISHU_AGENT_HOME || join(agentDirectory, 'feishu-agent');
let entry;
export function piCommand(args) {
  if (process.platform !== 'win32') return {command: 'pi', args};
  if (!entry) {
    const resolver = join(workspace, 'resolve-pi-runtime.ps1').replaceAll("'", "''");
    const root = workspace.replaceAll("'", "''");
    const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${resolver}'; Get-PiRuntimeEntry '${root}'`], {encoding:'utf8', windowsHide:true});
    if (result.status !== 0 || !existsSync(result.stdout.trim())) throw new Error('无法解析工作台 Pi 运行时');
    entry = result.stdout.trim();
  }
  return {command:process.execPath, args:[entry, ...args]};
}
function options(value) {
  // 使用 worker 角色启动飞书侧 Pi RPC：阻止 @llblab/pi-telegram 加载，避免飞书回答泄漏到 Telegram
  // 或与主工作台争夺 Telegram 轮询；agent-workspace 仍保持非 main 交互工具与记忆能力。
  return {...value, windowsHide:true, env:{...process.env, ...value?.env,
    PI_CODING_AGENT_DIR:agentDirectory, PI_AGENT_WORKSPACE_ROLE:'worker'}};
}
export function spawnPi(args, value) {
  const launch = piCommand(args);
  return spawn(launch.command, launch.args, options(value));
}
export function spawnPiSync(args, value) {
  const launch = piCommand(args);
  return spawnSync(launch.command, launch.args, options(value));
}
