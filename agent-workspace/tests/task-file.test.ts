/**
 * 任务文件：身份、幂等与参数边界。
 *
 * 使用临时数据库，不启动 Worker、不调用 Herdr、不发送 Telegram。
 */
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { derivedAgentName, parseTaskFile, taskFileHash } from '../src/task-file.ts';
import {TaskWorkspaces} from '../src/task-workspace.ts';

function valid(workspace: string, overrides: Record<string, unknown> = {}) {
  return {
    task_id: 'report-example-001',
    title: '整理项目调研报告',
    instruction: '说明背景、范围、产物与未确定事项；产出手机可读 HTML 报告。',
    workspace,
    acceptance: [{text: '报告回答约定问题且来源可核对', method: '逐条打开来源并核对正文结论'}],
    review_strategy: 'main-pi-review',
    max_reworks: 2,
    timeout_seconds: 900,
    delivery_file_name: 'report.html',
    ...overrides,
  };
}

test('脏目录先预检拒绝，补 base_ref 后同 task_id 只登记并启动一个目标', () => {
  const root = mkdtempSync(join(tmpdir(), 'task-preflight-'));
  const workspace = join(root, 'source'); mkdirSync(workspace);
  const git = (...args: string[]) => execFileSync('git', ['-C',workspace,...args], {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q'); git('config','user.email','fixture@example.invalid'); git('config','user.name','fixture');
  writeFileSync(join(workspace,'source.ts'),'export const value=1;');
  git('add','.'); git('commit','-qm','baseline');
  const commit = git('rev-parse','HEAD');
  writeFileSync(join(workspace,'source.ts'),'export const value=2;');
  const db = join(root,'state.db'), file = join(root,'task.json');
  const protocol = new DeliveryProtocol(db);
  try {
    assert.throws(() => protocol.registerTaskFile(parseTaskFile(valid(workspace)),file), /未提交修改/);
    assert.equal(protocol.recentGoals().length,0,'预检失败不固定包、不创建目标');
    assert.throws(() => protocol.registerTaskFile(parseTaskFile(valid(workspace,{base_ref:'does-not-exist'})),file));
    assert.equal(protocol.recentGoals().length,0,'无效基线也不固定包');
    const fixed = parseTaskFile(valid(workspace,{base_ref:commit}));
    const goal = protocol.registerTaskFile(fixed,file);
    const isolated = new TaskWorkspaces(join(root,'runs')).prepare(goal.id,workspace,fixed.base_ref);
    const run = protocol.startRun(goal.id,'fixture',isolated);
    assert.equal(protocol.registerTaskFile(fixed,file).id,goal.id);
    assert.equal(protocol.getGoal(goal.id).activeRunId,run.activeRunId);
    assert.equal(protocol.recentGoals().length,1);
    assert.throws(() => protocol.registerTaskFile({...fixed,instruction:'changed'},file), /已固定/);
  } finally {protocol.close();}
});

test('任务文件解析规范字段，支持中文与空格路径', () => {
  const root = mkdtempSync(join(tmpdir(), 'task-file-'));
  const workspace = join(root, '我的 项目');
  mkdirSync(workspace);
  const spec = parseTaskFile(valid(workspace));
  assert.equal(spec.task_id, 'report-example-001');
  assert.equal(spec.workspace, workspace.replace(/\\/gu, '\\'));
  assert.equal(spec.acceptance.length, 1);
  assert.equal(spec.review_strategy, 'main-pi-review');
  assert.equal(taskFileHash(spec), taskFileHash(parseTaskFile(valid(workspace))), '同内容哈希稳定');
});

test('未知字段、根目录、缺方法与非法的专门审查被拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'task-file-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  assert.throws(() => parseTaskFile({...valid(workspace), command: 'rm -rf'}), /未知字段/);
  assert.throws(() => parseTaskFile(valid('C:\\')), /具体项目绝对目录/);
  assert.throws(() => parseTaskFile(valid('relative/dir')), /具体项目绝对目录/);
  assert.throws(() => parseTaskFile(valid(workspace, {acceptance: [{text: '没有方法'}]})), /text 和 method/);
  for(const extra of [{review_strategy:'independent-reviewer'},{review_strategy:'independent-reviewer',review_reason:'旧提示要求专审'}]) {
    assert.throws(() => parseTaskFile(valid(workspace, extra)), /统一由主 Agent/);
  }
  const reason='主 Pi 验收的旧说明';
  const oldReason=valid(workspace,{review_reason:reason});
  const normalized=parseTaskFile(oldReason);
  assert.equal(normalized.review_reason,reason);
  assert.equal(taskFileHash(normalized),taskFileHash({
    task_id:oldReason.task_id,title:oldReason.title,instruction:oldReason.instruction,workspace,
    acceptance:oldReason.acceptance,review_strategy:'main-pi-review',review_reason:reason,
    max_reworks:oldReason.max_reworks,timeout_seconds:oldReason.timeout_seconds,delivery_file_name:oldReason.delivery_file_name,
  }),'保留旧字段和序列化位置，不改变已固定的任务包哈希');
  assert.throws(() => parseTaskFile(valid(workspace, {delivery_file_name: '../report.html'})), /单个文件名/);
  assert.throws(() => parseTaskFile(valid(workspace, {agent_name: 'Bad Name'})), /Herdr Agent 名/);
  assert.throws(() => parseTaskFile(valid(workspace, {max_reworks: 9})), /0–5/);
});

test('页面渠道字段贴合本地授权边界，非法形状与附件名被拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'task-file-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const page = {destination: 'reports', visibility: 'public'};
  const spec = parseTaskFile(valid(workspace, {page_delivery: page}));
  assert.deepEqual(spec.page_delivery, page);
  assert.equal(taskFileHash(spec), taskFileHash(parseTaskFile(valid(workspace, {page_delivery: page}))), '同一渠道哈希稳定');
  assert.equal(parseTaskFile(valid(workspace)).page_delivery, undefined, '未填写时保持附件交付');
  assert.throws(() => parseTaskFile(valid(workspace, {page_delivery: {destination: 'reports', visibility: 'team'}})), /private 或 public/);
  assert.throws(() => parseTaskFile(valid(workspace, {page_delivery: {destination: ' ', visibility: 'public'}})), /destination/);
  assert.throws(() => parseTaskFile(valid(workspace, {page_delivery: {...page, uploadBaseUrl: 'https://x.test'}})), /只能包含/);
  assert.throws(() => parseTaskFile(valid(workspace, {page_delivery: page, delivery_file_name: 'report.md'})), /\.html/);
});

test('task_id 派生稳定的 Herdr Agent 名', () => {
  assert.equal(derivedAgentName('report-example-001'), 'wp-report-example-001');
  assert.equal(derivedAgentName('中文任务 id'), derivedAgentName('中文任务 id'));
  assert.ok(derivedAgentName('x'.repeat(99)).length <= 32);
  assert.match(derivedAgentName('--'), /^wp-[a-z0-9_-]+$/u);
});

test('同一 task_id 相同内容只登记一个目标，内容漂移被拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'task-file-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const file = join(root, 'task.json');
  writeFileSync(file, JSON.stringify(valid(workspace)));
  const protocol = new DeliveryProtocol(join(root, 'state.db'));
  try {
    const first = protocol.registerTaskFile(parseTaskFile(valid(workspace)), file);
    assert.equal(first.dispatchMode, 'herdr-direct', '任务文件只对应常驻 Herdr Worker');
    assert.equal(first.reviewPolicy?.strategy, 'main-pi-review');
    const again = protocol.registerTaskFile(parseTaskFile(valid(workspace)), file);
    assert.equal(again.id, first.id);
    assert.throws(() => protocol.registerTaskFile(parseTaskFile(valid(workspace, {instruction: '换个说法'})), file), /已固定/);
    assert.equal(protocol.recentGoals().length, 1);
    assert.equal(protocol.taskFileForGoal(first.id)?.task_id, 'report-example-001');
    assert.equal(protocol.taskFileRecord('report-example-001').goalId, first.id);
    // 任务文件在派发前只登记目标，不进入旧队列。
    assert.deepEqual(protocol.queuedExecutions(), []);
  } finally { protocol.close(); }
});
