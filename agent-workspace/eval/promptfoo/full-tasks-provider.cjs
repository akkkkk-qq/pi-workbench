// Promptfoo 自定义 provider：每条完整任务只调用一次真实主模型单题入口。
// 不复制夹具或判分逻辑；Promptfoo 负责批量、并发与报表，结论仍来自 gradeModelCase。
const { spawn, execFile } = require('node:child_process');
const { join } = require('node:path');

const root = join(__dirname, '..', '..');
const CASES = new Set(['normal', 'wrong', 'interrupted']);

// 失败诊断只留退出码和少量末尾原文；结尾可能带凭据，先遮蔽常见格式。
function safeStderr(text) {
  return text
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '<bot-token>')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}/g, '<key>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <token>')
    .trim().slice(-300);
}

/** 取消时结束整棵进程树，避免只杀包装进程而遗留模型调用。 */
function terminateTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform !== 'win32') { try { child.kill('SIGKILL'); } catch {} return; }
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
}

class FullTasksProvider {
  id() {
    return 'pi-full-tasks';
  }

  async callApi(_prompt, context) {
    const id = String(context?.vars?.case ?? '');
    if (!CASES.has(id)) return { error: `未知完整任务题号：${id || '(空)'}` };
    const args = ['--import', 'tsx', join(root, 'eval', 'full-tasks', 'model-run.ts'), '--case', id, '--json'];
    // 只在显式设置时覆盖模型；否则沿用 model-run 自己的 settings.json 解析。
    if (process.env.FULL_TASKS_MODEL) args.push('--model', process.env.FULL_TASKS_MODEL);
    const started = Date.now();
    const { code, stdout, stderr, aborted, spawnError } = await new Promise(resolve => {
      const signal = context?.abortSignal;
      const child = spawn(process.execPath, args, { cwd: root, env: process.env, windowsHide: true });
      let out = '', err = '', settled = false;
      const finish = value => { if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); resolve(value); } };
      child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
      child.on('close', exitCode => finish({ code: exitCode, stdout: out, stderr: err }));
      // 启动失败时 close 可能不触发，必须单独收尾。
      child.once('error', error => finish({ code: null, stdout: out, stderr: err, spawnError: error.code ?? 'error' }));
      const onAbort = () => { terminateTree(child); finish({ code: null, stdout: out, stderr: err, aborted: true }); };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    const latencyMs = Date.now() - started;
    if (aborted) return { error: '评测已取消', latencyMs };
    if (spawnError) return { error: `无法启动评测子进程（${spawnError}）`, latencyMs };
    let record;
    try {
      record = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '');
    } catch {
      return { error: `评测子进程未返回记录（退出码 ${code}）：${safeStderr(stderr) || '无诊断输出'}` };
    }
    // 运行异常与预算耗尽要和业务判错分开，不能记成一次普通失败。
    if (record.status === 'error') {
      return { error: `error: ${record.error}`, latencyMs, metadata: { case: id, status: record.status } };
    }
    const details = record.details && typeof record.details === 'object' ? record.details : {};
    const evidence = details.evidence && typeof details.evidence === 'object' ? details.evidence : {};
    return {
      output: JSON.stringify(record),
      latencyMs,
      metadata: {
        case: id, model: record.model, turns: details.turns ?? null, status: record.status,
        actions: Array.isArray(evidence.actions) ? evidence.actions.filter(a => a.ok).map(a => a.name) : [],
        artifact: evidence.artifact?.name ?? null,
        received: Array.isArray(evidence.received) ? evidence.received.length : 0,
        state: evidence.status ?? null,
      },
    };
  }
}

module.exports = FullTasksProvider;
