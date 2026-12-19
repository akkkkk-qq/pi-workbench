// 通用评测协议 Promptfoo Provider：通过 eval/all.ts 单题出口统一驱动 fixed-decision、harness 与 memory。
// 判分完全复用各套件原有的确定性 grader，Promptfoo 只负责并发编排与对比报表。
const { spawn, execFile } = require('node:child_process');
const { join } = require('node:path');

const root = join(__dirname, '..', '..');

function safeStderr(text) {
  return text
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '<bot-token>')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}/g, '<key>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <token>')
    .trim().slice(-300);
}

function terminateTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform !== 'win32') { try { child.kill('SIGKILL'); } catch {} return; }
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
}

class SuiteProtocolProvider {
  constructor(options = {}) {
    this.suite = options.config?.suite || 'fixed-decision';
    this.modelEnvKey = options.config?.modelEnv || 'EVAL_MODEL';
  }

  id() {
    return `pi-${this.suite}`;
  }

  async callApi(_prompt, context) {
    const id = String(context?.vars?.case ?? '');
    if (!id) return { error: '用例缺少 vars.case' };
    const args = ['--import', 'tsx', join(root, 'eval', 'all.ts'), '--run', '--suite', this.suite, '--case', id, '--json'];
    const model = process.env[this.modelEnvKey] || process.env.EVAL_MODEL;
    if (model) args.push('--model', model);
    const started = Date.now();
    const { code, stdout, stderr, aborted, spawnError } = await new Promise(resolve => {
      const signal = context?.abortSignal;
      const child = spawn(process.execPath, args, { cwd: root, env: process.env, windowsHide: true });
      let out = '', err = '', settled = false;
      const finish = value => { if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); resolve(value); } };
      child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
      child.on('close', exitCode => finish({ code: exitCode, stdout: out, stderr: err }));
      child.once('error', error => finish({ code: null, stdout: out, stderr: err, spawnError: error.code ?? 'error' }));
      const onAbort = () => { terminateTree(child); finish({ code: null, stdout: out, stderr: err, aborted: true }); };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    const latencyMs = Date.now() - started;
    if (aborted) return { error: '评测已取消', latencyMs };
    if (spawnError) return { error: `无法启动评测子进程（${spawnError}）`, latencyMs };
    let batch;
    try {
      batch = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '');
    } catch {
      return { error: `评测子进程未返回协议 JSON（退出码 ${code}）：${safeStderr(stderr) || '无诊断输出'}` };
    }
    const record = Array.isArray(batch?.results) ? batch.results[0] : batch;
    if (!record || typeof record !== 'object') return { error: '协议输出缺少单题记录', latencyMs };
    if (record.status === 'error') {
      return { error: `error: ${record.error}`, latencyMs, metadata: { case: id, suite: this.suite, status: record.status } };
    }
    return {
      output: JSON.stringify(record),
      latencyMs,
      metadata: {
        suite: this.suite,
        case: id,
        status: record.status,
        promptVersion: record.promptVersion ?? null,
      },
    };
  }
}

module.exports = SuiteProtocolProvider;
