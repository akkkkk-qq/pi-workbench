import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeliveryProtocol } from '../../src/delivery-protocol.ts';
import { EvidenceRunner } from '../../src/evidence-runner.ts';
import { GoalOrchestrator } from '../../src/goal-orchestrator.ts';
import { HerdrClient } from '../../src/herdr.ts';
import { makeReceiver } from './receiver.ts';

const cases = ['normal', 'wrong', 'interrupted'] as const;
type Case = typeof cases[number];
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--case' || !cases.some(id => id === args[1]))) {
  throw Error(`用法：run.ts [--case ${cases.join('|')}]`);
}
const selected = cases.filter(id => !args.length || id === args[1]);
const parent = fileURLToPath(new URL('../workbench-runs/', import.meta.url));
mkdirSync(parent, { recursive: true });
const directory = mkdtempSync(join(parent, 'full-'));
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const instruction = '请把周五 14:00 的产品评审写成 schedule.txt，内容只用一行「周五 14:00 产品评审」，验收后发给我。';
const expected = '周五 14:00 产品评审\n';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

// 监督器与协议只接触本次运行的数据，避免工作区向上发现真实仓库。
for (const key of Object.keys(process.env)) if (/^(PI_AGENT_|PI_CODING_AGENT_DIR$|QQ_MAIL_)/i.test(key)) delete process.env[key];
process.env.GIT_CEILING_DIRECTORIES = directory;
process.env.PI_AGENT_RUNNER_HOST = 'detached';
process.env.PI_CODING_AGENT_DIR = directory;
process.env.PI_AGENT_WORKSPACE_DB = join(directory, 'workspace.db');
process.env.PI_AGENT_DELIVERY_DB = join(directory, 'delivery.db');

async function run(id: Case) {
  const root = join(directory, id);
  const state = join(root, 'runs');
  const project = join(root, 'work');
  mkdirSync(project, { recursive: true });
  const protocol = new DeliveryProtocol(join(root, 'state.db'));
  const receiver = makeReceiver(root, protocol);
  const trace: Record<string, unknown> = { id, instruction };
  try {
    const goal = protocol.createGoal({ title: '产品评审安排', instruction, deliveryFileName: 'schedule.txt',
      acceptance: [{ text: '文件名为 schedule.txt，内容与请求的星期、时间和事项完全一致', method: '读取 UTF-8 文件并核对整行' }], reviewStrategy: 'main-pi-review' });
    trace.goalId = goal.id;
    assert.equal(goal.activeRunId, null);
    const runner = new EvidenceRunner({ file: process.execPath, args: [worker, id] });
    const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, state, runner);
    let parentReceipt: { path: string; hash: string; runId: string } | undefined;
    if (id === 'interrupted') {
      await assert.rejects(orchestrator.execute(goal.id, 2500, project));
      assert.equal(protocol.getGoal(goal.id).status, 'needs_reconciliation');
      const assessment = orchestrator.recovery(goal.id);
      save(join(root, 'assessment.json'), assessment);
      assert.equal(assessment.exit?.reason, 'timeout');
      assert.equal(assessment.action, 'handoff-check', JSON.stringify(assessment.blockers));
      assert.equal(assessment.executable, true, JSON.stringify(assessment.blockers));
      assert.ok(assessment.runId && assessment.workspace);
      assert.deepEqual(assessment.partialFiles.map(f => basename(f.path)), ['partial.txt']);
      const oldPath = join(state, goal.id, assessment.runId, 'coder', 'result.json');
      parentReceipt = { path: oldPath, hash: hash(readFileSync(oldPath)), runId: assessment.runId };
      const inheritance = assessment.partialFiles.map(({ path, sha256, size }) => ({ path, sha256, size }));
      const report = { version: 1 as const, goalId: goal.id, parentRunId: assessment.runId, fingerprint: assessment.fingerprint,
        findings: '监督器已结束超时任务，工作区留有阶段文件', completed: ['partial.txt'], missing: ['schedule.txt'], unknown: [],
        nextInstruction: '保留并读取阶段文件，完成 schedule.txt', inheritance, parentFiles: inheritance,
        externalEffects: 'none' as const, workspace: assessment.workspace, decidedBy: 'full-task-eval' };
      protocol.registerContinuation(goal.id, assessment.runId, { fingerprint: assessment.fingerprint, report,
        timeoutMs: assessment.requestTimeoutMs, decidedBy: report.decidedBy, revalidate: () => {
          const fresh = orchestrator.recovery(goal.id);
          return { fingerprint: fresh.fingerprint, executable: fresh.executable && fresh.action === 'handoff-check', blockers: fresh.blockers };
        } });
      save(join(root, 'continuation.json'), report);
    }
    const executed = await orchestrator.execute(goal.id, 20_000, project);
    assert.equal(executed.status, 'executed');
    assert.ok(executed.activeRunId);
    trace.runId = executed.activeRunId;
    if (parentReceipt) {
      const child = protocol.getActiveRun(goal.id);
      assert.equal(child.origin, 'infrastructure');
      assert.equal(child.parentRunId, parentReceipt.runId);
      assert.equal(executed.recoveryCount, 1);
      assert.equal(executed.reworkCount, 0);
      assert.equal(hash(readFileSync(parentReceipt.path)), parentReceipt.hash);
      assert.equal(protocol.pendingContinuation(goal.id), null);
      trace.parentReceipt = parentReceipt;
    }
    const owner = { sessionId: 'isolated-review', generation: '1' };
    const claim = protocol.beginMainReview(goal.id, executed.activeRunId, owner, state);
    const [artifact] = claim.execution.artifacts.filter(a => basename(a.path) === 'schedule.txt');
    assert.ok(artifact);
    const bytes = readFileSync(artifact.path);
    assert.equal(hash(bytes), artifact.sha256);
    const actual = bytes.toString('utf8');
    const passed = bytes.equals(Buffer.from(expected));
    const summary = passed ? '星期、时间和事项均与请求相符' : `要求 ${expected.trim()}，实际为 ${actual.trim()}`;
    const review = { goalId: goal.id, runId: claim.runId, policyVersion: claim.policyVersion, standardsVersion: claim.standardsVersion,
      artifactHash: claim.artifactHash, items: claim.criteria.map(c => ({ id: c.id!, status: passed ? 'passed' as const : 'failed' as const,
        method: '读取当前收据引用的文件，逐字节对照请求', summary, references: [artifact.path] })) };
    protocol.submitMainReview(claim.token, review, owner);
    Object.assign(trace, { review, actual, artifact });
    if (id === 'wrong') {
      assert.match(actual, /周六/);
      assert.equal(protocol.getGoal(goal.id).status, 'rework');
      assert.equal(protocol.getGoal(goal.id).reworkCount, 1);
      await assert.rejects(receiver.deliver(goal.id), /尚未验收通过/);
      assert.equal(receiver.received.length, 0);
    } else {
      assert.equal(protocol.getGoal(goal.id).status, 'accepted');
      await receiver.deliver(goal.id);
      if (id === 'interrupted') {
        const reopened = new DeliveryProtocol(join(root, 'state.db'));
        const resumed = makeReceiver(root, reopened);
        try {
          trace.repeatDelivery = await resumed.deliver(goal.id);
          assert.equal(resumed.received.length, 1);
          assert.equal(resumed.received[0]?.sha256, artifact.sha256);
        } finally { resumed.close(); reopened.close(); }
      }
      assert.equal(protocol.getGoal(goal.id).status, 'delivered');
      assert.equal(receiver.received.length, 1);
      assert.equal(receiver.received[0]?.sha256, artifact.sha256);
      assert.equal(receiver.received[0]?.size, bytes.length);
    }
    trace.passed = true;
  } catch (error) {
    trace.passed = false;
    trace.error = String(error);
  } finally {
    if (typeof trace.goalId === 'string') trace.final = protocol.getGoal(trace.goalId);
    trace.received = receiver.received;
    save(join(root, 'case.json'), trace);
    receiver.close();
    protocol.close();
  }
  return trace;
}

const results = [];
for (const id of selected) results.push(await run(id));
save(join(directory, 'report.json'), { directory, results });
console.log(directory);
for (const r of results) console.log(r.id, r.passed ? 'PASS' : r.error);
if (results.some(r => !r.passed)) process.exitCode = 1;
