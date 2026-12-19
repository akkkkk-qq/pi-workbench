import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { EvidenceRunner } from '../src/evidence-runner.ts';

test('原样继承与允许修订在执行者自检使用相同门禁', () => {
  const root = mkdtempSync(join(tmpdir(), 'inheritance-contract-'));
  const cwd = join(root, 'project'), dir = join(root, 'runs', 'coder');
  mkdirSync(cwd); mkdirSync(dir, { recursive: true });
  const path = join(cwd, 'page.html');
  writeFileSync(path, 'original');
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify({ [path]: sha256 }));
  writeFileSync(join(dir, 'coder-result.json'), JSON.stringify({ taskId: 'g', runId: 'r', reason: 'goal_complete', summary: 'done', artifacts: [path] }));
  const check = (mode: 'preserve' | 'revise' | undefined, content: string) => {
    writeFileSync(path, content);
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ phase: 'coder', taskId: 'g', runId: 'r', cwd,
      inherited: [{ path, sha256, ...(mode ? { mode } : {}) }] }));
    return spawnSync(process.execPath, ['src/check-result.mjs', dir], { encoding: 'utf8' });
  };
  for (const mode of [undefined, 'preserve'] as const) {
    assert.equal(check(mode, 'original').status, 0);
    const modified = check(mode, 'modified');
    assert.equal(modified.status, 1, '原样继承被改动必须在自检时拒绝，不能等最终提交');
    assert.match(modified.stdout, /继承产物的内容与核查记录不一致/);
  }
  assert.equal(check('revise', 'modified').status, 0);
  assert.equal(check('revise', 'original').status, 0);
});

test('跳过自检也不能让监督器接受被修改的原样继承文件', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'inheritance-supervisor-'));
  const path = join(root, 'page.html'); writeFileSync(path, 'original');
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, `import {writeFileSync} from 'node:fs';
    import {waitForWorkerAdmission} from ${JSON.stringify(new URL('./helpers/worker-admission.mjs', import.meta.url).href)};
    await waitForWorkerAdmission();
    writeFileSync(${JSON.stringify(path)},'modified');
    writeFileSync(process.env.TASK_RESULT_PATH,JSON.stringify({taskId:process.env.TASK_ID,runId:process.env.TASK_RUN_ID,reason:'goal_complete',summary:'done',artifacts:[${JSON.stringify(path)}]}));`);
  const runner = new EvidenceRunner({ file: process.execPath, args: [worker] });
  await assert.rejects(runner.run({ taskId: 'g', runId: 'r', phase: 'coder', cwd: root,
    dir: join(root, 'runs', 'coder'), prompt: 'fixture', timeoutMs: 10000,
    inherited: [{ path, sha256, mode: 'preserve' }] }), /继承产物的内容与核查记录不一致/);
});
