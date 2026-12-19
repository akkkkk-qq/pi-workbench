import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OpsCall {
  dir: string;
  system: string;
  input: string;
  model: string;
  timeoutMs: number;
  piCli: string;
}

type Result = { text: string; model: string; durationMs: number; usage?: unknown };
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MS = 15 * 60_000;
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,199}$/;
const stops = ['stop', 'length', 'toolUse', 'error', 'aborted', 'deferred', 'pending'];

// 只允许本模块的固定说明进入错误和 trace；解析器、文件系统和子进程错误可携带原文。
class OpsError extends Error {}
const protocolError = () => new OpsError('Pi JSON 事件格式无效或不完整');
type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function pickUsage(value: unknown) {
  const usage = object(value);
  const result: Record<string, number> = {};
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'totalTokens']) {
    const n = usage[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) result[key] = n;
  }
  return Object.keys(result).length ? result : undefined;
}

interface Trace {
  model?: string;
  stopReason?: string;
  usage?: Record<string, number>;
  toolObserved: boolean;
  settled: boolean;
  exitCode: number | null;
}

function readEvents(expected: string, trace: Trace) {
  let text: string | undefined;
  const rejectTool = () => {
    trace.toolObserved = true;
    throw new OpsError('受限调用观察到工具声明、请求或执行');
  };
  const inspectMessage = (message: Fields) => {
    if (message.role === 'toolResult' || message.stopReason === 'toolUse' ||
        (Array.isArray(message.toolsAdded) && message.toolsAdded.length) ||
        (Array.isArray(message.content) && message.content.some(block => object(block).type === 'toolCall'))) rejectTool();
  };
  return {
    accept(line: string) {
      const event = object(JSON.parse(line));
      if (typeof event.type !== 'string') throw protocolError();
      const message = object(event.message);
      inspectMessage(message);
      if (Array.isArray(event.messages)) for (const msg of event.messages) inspectMessage(object(msg));
      const delta = object(event.assistantMessageEvent);
      if (event.type.startsWith('tool_execution_') || String(delta.type).startsWith('toolcall_') ||
          (Array.isArray(event.toolResults) && event.toolResults.length)) rejectTool();
      if (event.type.startsWith('auto_retry_') || event.type.startsWith('compaction_') || event.willRetry === true) {
        throw new OpsError('Pi 进入重试或压缩，超出单次调用范围');
      }
      if (event.type === 'agent_settled') {
        if (event.aborted !== false || text === undefined || trace.settled) throw new OpsError('Pi 未正常结束本轮调用');
        trace.settled = true;
      }
      if (event.type !== 'message_end' || message.role !== 'assistant') return;
      if (text !== undefined) throw new OpsError('Pi 返回了多条助手回答');
      const { model, provider, stopReason, content } = message;
      if (typeof stopReason === 'string' && stops.includes(stopReason)) trace.stopReason = stopReason;
      trace.usage = pickUsage(message.usage);
      if (typeof model !== 'string' || typeof provider !== 'string' || !modelId.test(model) || !modelId.test(provider) || provider.includes('/')) {
        throw new OpsError('Pi 回答缺少有效模型身份');
      }
      const identity = `${provider}/${model}`;
      if (expected !== identity && (expected.includes('/') || expected !== model)) throw new OpsError('Pi 回答的模型身份与请求不符');
      trace.model = identity;
      if (stopReason !== 'stop') throw new OpsError(`Pi 回答未完成（${trace.stopReason ?? '未知停止原因'}）`);
      if (!Array.isArray(content)) throw protocolError();
      const parts: string[] = [];
      for (const block of content.map(object)) {
        if (block.type === 'thinking') continue;
        if (block.type !== 'text' || typeof block.text !== 'string') throw protocolError();
        parts.push(block.text);
      }
      text = parts.join('');
      if (!text.trim()) throw new OpsError('Pi 未返回可见回答');
    },
    answer() {
      if (!trace.settled || text === undefined) throw new OpsError('缺少完整的 Pi 回答或结束事件');
      return text;
    },
  };
}

async function terminateTree(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const ok = await new Promise<boolean>(done => execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 3000 }, error => done(!error)));
    if (ok || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    throw new OpsError('Pi 进程树清理未确认');
  }
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new OpsError('Pi 进程树清理未确认'); }
}

async function invoke(request: OpsCall, cwd: string, trace: Trace): Promise<string> {
  const env = { ...process.env };
  // 保留 provider 凭据与代理，隔断父 Node 预加载、诊断输出和主实例角色。
  for (const key of Object.keys(env)) {
    if (/^(NODE_OPTIONS|NODE_V8_COVERAGE|NODE_REDIRECT_WARNINGS|PI_AGENT_WORKSPACE_ROLE)$/i.test(key)) delete env[key];
  }
  env.PI_CODING_AGENT_DIR = resolve(env.PI_CODING_AGENT_DIR || fileURLToPath(new URL('../../.pi-agent-joye/', import.meta.url)));
  env.PI_AGENT_WORKSPACE_ROLE = 'worker';
  env.PI_TELEMETRY = '0';
  const args = [resolve(request.piCli), '--mode', 'json', '--no-session', '--no-extensions', '--no-tools', '--no-mcp',
    '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve', '--offline',
    '--model', request.model, '--system-prompt', join(cwd, 'system.txt'), '--append-system-prompt', ''];
  const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe' });
  const parser = readEvents(request.model, trace);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let fragments: Buffer[] = [];
  let bytes = 0;
  return new Promise<string>((done, reject) => {
    let failed = false;
    const fail = (error: OpsError) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      void terminateTree(child).then(() => reject(error), () => reject(new OpsError(`${error.message}；Pi 进程树清理未确认`))).finally(() => {
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      });
    };
    const timer = setTimeout(() => fail(new OpsError('Pi 调用超时')), request.timeoutMs);
    const count = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) fail(new OpsError('Pi 输出超过 2 MiB 上限'));
      return !failed;
    };
    child.stderr.on('data', count);
    child.stdout.on('data', (chunk: Buffer) => {
      if (!count(chunk)) return;
      // JSONL 仅以 LF 切行；UTF-8 字符可以跨管道块，U+2028 可以出现在 JSON 字符串里。
      try {
        let start = 0;
        for (let lf = chunk.indexOf(10); lf !== -1; lf = chunk.indexOf(10, start)) {
          fragments.push(chunk.subarray(start, lf));
          parser.accept(decoder.decode(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments)));
          fragments = [];
          start = lf + 1;
        }
        if (start < chunk.length) fragments.push(chunk.subarray(start));
      } catch (error) { fail(error instanceof OpsError ? error : protocolError()); }
    });
    child.once('error', () => fail(new OpsError('无法启动 Pi CLI')));
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // 启动即失败时管道也可能先关闭，保留随后的真实退出码。
      if (error.code !== 'EPIPE' && error.code !== 'EOF') fail(new OpsError('向 Pi 发送输入失败'));
    });
    child.once('close', code => {
      trace.exitCode = code;
      clearTimeout(timer);
      if (failed) return;
      if (code !== 0) return reject(new OpsError(code === null ? 'Pi 被信号终止' : `Pi 退出码 ${code}`));
      try {
        if (fragments.length) throw protocolError();
        done(parser.answer());
      } catch (error) { reject(error); }
    });
    child.stdin.end(request.input, 'utf8');
  });
}

/** dir 是本次调用的证据目录；piCli 是由调用者解析的实际 Node CLI 入口。 */
export async function callOpsModel(request: OpsCall): Promise<Result> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let file;
  try {
    await mkdir(request.dir, { recursive: true });
    file = await open(join(request.dir, 'trace.json'), 'wx', 0o600);
  } catch { throw new OpsError('无法创建本次 trace.json，请检查目录权限或使用新的调用目录'); }
  const trace: Trace = { toolObserved: false, settled: false, exitCode: null };
  let cwd: string | undefined;
  let text: string | undefined;
  let failure: OpsError | undefined;
  try {
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > MAX_MS) throw new OpsError('timeoutMs 须为 1 到 900000 的整数');
    if (typeof request.model !== 'string' || !modelId.test(request.model)) throw new OpsError('请指定确切的模型标识');
    if (!request.system?.trim() || !request.input?.trim()) throw new OpsError('系统提示与输入不能为空');
    if (!request.piCli?.trim()) throw new OpsError('缺少 Pi CLI 入口');
    cwd = await mkdtemp(join(tmpdir(), 'pi-ops-'));
    await writeFile(join(cwd, 'system.txt'), request.system, { mode: 0o600, encoding: 'utf8' });
    text = await invoke(request, cwd, trace);
  } catch (error) { failure = error instanceof OpsError ? error : new OpsError('无法准备隔离目录或启动 Pi CLI'); }
  if (cwd) {
    try { await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch { failure = new OpsError('无法清理 Pi 临时目录'); }
  }
  const durationMs = elapsed();
  try {
    await file.writeFile(`${JSON.stringify({ ...trace, durationMs, status: failure ? 'error' : 'ok', error: failure?.message }, null, 2)}\n`);
  } catch { throw new OpsError('无法写入本次 trace.json'); }
  finally { await file.close().catch(() => { throw new OpsError('无法关闭本次 trace.json'); }); }
  if (failure) throw failure;
  return { text: text!, model: trace.model!, durationMs, ...(trace.usage && { usage: trace.usage }) };
}
