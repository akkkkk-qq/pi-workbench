import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { lookupClassifiedMemory, openClassifiedMemory, writeClassifiedMemory, type MemoryWrite } from '../../.pi-agent-joye/lib/classified-memory.ts';
import { applyMemoryMigration, previewMemoryMigration } from '../../.pi-agent-joye/lib/memory-migration.ts';
import { applyMemoryDream, createMemoryDream, formatMemoryDreamLocal, rollbackMemoryDream } from '../../.pi-agent-joye/lib/memory-dream.ts';

const started = new Date('2026-10-01T09:00:00Z');
const now = new Date('2026-10-02T09:00:00Z');
const expires = '2026-10-02T17:00:00+08:00';
const fact = (value: string) => `<!-- memory-fact: delivery.review-policy = ${value} -->`;

function fixture(t: TestContext, classified = true) {
  const root = mkdtempSync(join(tmpdir(), 'work pi 记忆体检 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'project');
  const dir = join(root, 'agent');
  mkdirSync(workspace); mkdirSync(dir);
  const legacy = join(dir, 'memory.md');
  writeFileSync(legacy, '# Memory\n\n## 提醒：2026-09-20\n旧提醒正文。\n\n§\n\n重复正文。\n\n§\n\n重复正文。\n');
  const doc = join(workspace, 'AGENTS.md');
  writeFileSync(doc, `# AGENTS\n\n${fact('main-pi-review')}\n`);
  if (classified) applyMemoryMigration(dir, previewMemoryMigration(dir).plan_id, started);
  const memory = openClassifiedMemory(dir);
  const add = (id: string, props: Partial<MemoryWrite>) => {
    const op = { action: 'add', id, type: 'reference', title: id, content: '内容', ...props } as const;
    const result = writeClassifiedMemory(dir, op, op.scope ?? workspace, started);
    assert.equal(result.success, true, JSON.stringify(result));
    return result;
  };
  return { dir, workspace, legacy, doc, memory, add };
}

test('离线体检识别到期、精确重复和仓库冲突，扫描不改写分类或旧版记忆', t => {
  const f = fixture(t);
  f.add('expiring', { content: '仅测试窗口有效。', expires_at: expires });
  f.add('keep', { content: '同一条测试建议。', verified_by: 'user' });
  f.add('duplicate', { content: '同一条测试建议。' });
  f.add('different-scope', { content: '同一条测试建议。', scope: f.workspace });
  f.add('conflict', { content: fact('independent-reviewer'), scope: f.workspace });
  f.add('mixed', { content: `${fact('independent-reviewer')}\n另一项仍有效的说明。`, scope: f.workspace });
  f.add('other-project', { content: fact('independent-reviewer'), scope: join(f.dir, 'other-project') });
  const oldLegacy = readFileSync(f.legacy);
  const current = (id: string) => readFileSync(join(f.memory!, 'reference', `${id}.md`));
  const before = current('conflict');
  const report = createMemoryDream(f.dir, f.workspace, now);
  assert.equal(report.plan.mode, 'classified');
  assert.deepEqual(current('conflict'), before);
  assert.deepEqual(readFileSync(f.legacy), oldLegacy);
  const items = report.plan.findings.filter(item => item.target.ref && !item.target.ref.id.startsWith('legacy-'));
  assert.deepEqual(items.map(item => [item.target.ref?.id, item.kind, item.action]).sort(), [
    ['conflict', 'source-conflict', 'revoke'], ['duplicate', 'duplicate', 'revoke'], ['expiring', 'expired', 'revoke'], ['mixed', 'source-conflict', 'review'],
  ]);
  const conflict = items.find(item => item.kind === 'source-conflict')!;
  assert.match(conflict.diff!, /active[\s\S]*revoked/);
  assert.deepEqual(conflict.evidence.map(e => [e.path, e.line, e.value]), [
    ['memories/reference/conflict.md', undefined, 'independent-reviewer'], ['AGENTS.md', 3, 'main-pi-review'],
  ]);
  assert.ok(report.plan.findings.some(item => item.kind === 'legacy-date' && item.action === 'review'));
  assert.ok(report.plan.findings.some(item => item.kind === 'duplicate' && item.target.path === 'memory.md'));
  assert.doesNotMatch(readFileSync(report.path, 'utf8'), /旧提醒正文|另一项仍有效|同一条测试建议/);
  assert.equal(createMemoryDream(f.dir, f.workspace, now).id, report.id);
});

test('识别工作区失效路径锚点与迁移待审积压，本机格式化展示可读清单且待审项可撤销回滚', t => {
  const f = fixture(t);
  mkdirSync(join(f.workspace, 'agent-workspace', 'src'), { recursive: true });
  writeFileSync(join(f.workspace, 'agent-workspace', 'src', 'active-entry.ts'), 'export const ok = true;\n');
  f.add('valid-anchor', {
    title: '有效源码引用',
    content: '主入口见 `agent-workspace/src/active-entry.ts`，命令示例 `--flag value` 不应误报。',
  });
  f.add('dead-anchor', {
    title: '旧独立审阅模块说明',
    content: '旧流程依赖 `agent-workspace/src/removed-reviewer.ts` 处理专审。',
  });
  const report = createMemoryDream(f.dir, f.workspace, now);
  const stale = report.plan.findings.find(item => item.target.ref?.id === 'dead-anchor');
  assert.ok(stale, '缺失的工作区相对路径应被识别为 stale-path');
  assert.equal(stale!.kind, 'stale-path');
  assert.equal(stale!.action, 'review');
  assert.equal(stale!.evidence[0]?.value, 'agent-workspace/src/removed-reviewer.ts');
  assert.equal(report.plan.findings.some(item => item.target.ref?.id === 'valid-anchor'), false, '真实存在的路径不应误报');

  // 迁移隔离出的 needs_review 条目应纳入分类体检并支持审核撤销与原状态回滚
  const quarantined = report.plan.findings.find(item => item.kind === 'needs-review' && item.target.ref?.id === 'legacy-memory-1');
  assert.ok(quarantined, 'needs_review 条目应进入体检列表');
  const localText = formatMemoryDreamLocal(f.dir, report);
  assert.match(localText, /\[stale-path\/review\] reference\/dead-anchor .* — 旧独立审阅模块说明/);
  assert.match(localText, /\[needs-review\/revoke\] reference\/legacy-memory-1/);

  const targetFile = join(f.memory!, 'reference', 'legacy-memory-1.md');
  const beforeBytes = readFileSync(targetFile);
  assert.equal(applyMemoryDream(f.dir, report.id, quarantined!.id, now).status, 'applied');
  assert.match(readFileSync(targetFile, 'utf8'), /status: "revoked"/);
  assert.equal(rollbackMemoryDream(f.dir, report.id, quarantined!.id, now).status, 'rolled-back');
  assert.deepEqual(readFileSync(targetFile), beforeBytes);
});

test('确认只撤销所选条目，旧记忆退出召回；回滚恢复原文且到期不会复活', t => {
  const f = fixture(t);
  f.add('expiring', { expires_at: expires });
  f.add('stale-fact', { content: fact('independent-reviewer'), scope: f.workspace });
  const report = createMemoryDream(f.dir, f.workspace, now);
  const idOf = (id: string) => report.plan.findings.find(item => item.target.ref?.id === id)!.id;
  const conflict = idOf('stale-fact');
  const timed = idOf('expiring');
  const active = (id: string) => lookupClassifiedMemory(f.memory!, { id }, f.workspace, now.getTime()).records.length;
  const file = join(f.memory!, 'reference', 'stale-fact.md');
  const prior = readFileSync(file);
  assert.equal(active('stale-fact'), 1);
  const applied = applyMemoryDream(f.dir, report.id, conflict, now);
  assert.equal(applied.status, 'applied');
  assert.equal(active('stale-fact'), 0);
  assert.equal(applyMemoryDream(f.dir, report.id, conflict, now).status, 'already-applied');
  assert.match(readFileSync(join(f.memory!, 'reference', 'expiring.md'), 'utf8'), /status: "active"/);
  assert.equal(applyMemoryDream(f.dir, report.id, timed, now).status, 'applied');
  assert.equal(rollbackMemoryDream(f.dir, report.id, timed, now).status, 'rolled-back');
  assert.equal(active('expiring'), 0);
  assert.equal(rollbackMemoryDream(f.dir, report.id, conflict, now).status, 'rolled-back');
  assert.equal(rollbackMemoryDream(f.dir, report.id, conflict, now).status, 'already-rolled-back');
  assert.deepEqual(readFileSync(file), prior);
  assert.equal(active('stale-fact'), 1);
  assert.throws(() => applyMemoryDream(f.dir, report.id, conflict, now), /回滚/);
});

test('拒绝过期提案、失效依据、重复组保留项变化和覆盖后续编辑的回滚', t => {
  const f = fixture(t);
  f.add('stale', { content: fact('old'), scope: f.workspace });
  f.add('keeper', { content: '保持原样。', verified_by: 'user' });
  f.add('extra', { content: '保持原样。' });
  const report = createMemoryDream(f.dir, f.workspace, now);
  const entry = (id: string) => report.plan.findings.find(item => item.target.ref?.id === id)!.id;
  const id = entry('stale');
  assert.throws(() => applyMemoryDream(f.dir, report.id, id, new Date(now.getTime() + 86_400_001)), /提案已过期/);
  writeFileSync(f.doc, `${fact('new-policy')}\n`);
  assert.throws(() => applyMemoryDream(f.dir, report.id, id, now), /核验依据已变化/);
  const keep = lookupClassifiedMemory(f.memory!, { id: 'keeper' }, f.workspace, now.getTime()).records[0];
  assert.equal(writeClassifiedMemory(f.dir, { action: 'replace', id: keep.id, expected_revision: keep.revision, content: '用户给了新约定。', verified_by: 'user' }, f.workspace, now).success, true);
  assert.throws(() => applyMemoryDream(f.dir, report.id, entry('extra'), now), /核验依据已变化/);
  const fresh = createMemoryDream(f.dir, f.workspace, now);
  const selected = fresh.plan.findings.find(item => item.target.ref?.id === 'stale')!;
  const reportPath = fresh.path;
  const recorded = readFileSync(reportPath, 'utf8');
  writeFileSync(reportPath, recorded.replace('new-policy', 'tampered-policy'));
  assert.throws(() => applyMemoryDream(f.dir, fresh.id, selected.id, now), /篡改/);
  writeFileSync(reportPath, recorded);
  const lock = join(f.memory!, '.write.lock');
  writeFileSync(lock, 'other writer');
  assert.throws(() => applyMemoryDream(f.dir, fresh.id, selected.id, now), /EEXIST/);
  assert.equal(readFileSync(lock, 'utf8'), 'other writer');
  rmSync(lock);
  const applied = applyMemoryDream(f.dir, fresh.id, selected.id, now);
  assert.equal(existsSync(applied.receipt), true);
  const edited = join(f.memory!, 'reference', 'stale.md');
  writeFileSync(edited, readFileSync(edited, 'utf8') + '\n后续人工标记。\n');
  assert.throws(() => rollbackMemoryDream(f.dir, fresh.id, selected.id, now), /不会覆盖后续修改/);
  assert.match(readFileSync(edited, 'utf8'), /后续人工标记/);
});

test('冲突的权威来源及文档示例不构成撤销依据；旧日期只提示核对', t => {
  const f = fixture(t, false);
  writeFileSync(f.legacy, `# Memory\n\n## 提醒：2026-09-20\n${fact('legacy-policy')}\n`);
  writeFileSync(join(f.workspace, 'README.md'), `\`\`\`md\n${fact('example-only')}\n\`\`\`\n${fact('another-policy')}\n`);
  const report = createMemoryDream(f.dir, f.workspace, now);
  assert.equal(report.plan.mode, 'legacy');
  assert.match(report.plan.diagnostics.join(' '), /AGENTS\.md:3.*README\.md:4/);
  assert.deepEqual(report.plan.findings.map(item => [item.kind, item.action]), [['legacy-date', 'review']]);
  assert.throws(() => applyMemoryDream(f.dir, report.id, report.plan.findings[0].id, now), /只能人工核对/);
  assert.equal(openClassifiedMemory(f.dir), null);
});

test('CLI 在中文与空格路径下扫描、撤销和回滚，恢复 CRLF 原文', t => {
  const f = fixture(t);
  f.add('cli-conflict', { content: fact('old-policy'), scope: f.workspace });
  const target = join(f.memory!, 'reference', 'cli-conflict.md');
  writeFileSync(target, readFileSync(target, 'utf8').replaceAll('\n', '\r\n'));
  const prior = readFileSync(target);
  const cli = fileURLToPath(new URL('../../.pi-agent-joye/scripts/memory-dream.ts', import.meta.url));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, '--dir', f.dir, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const report = run('--workspace', f.workspace);
  const item = report.plan.findings.find((item: { target: { ref?: { id: string } } }) => item.target.ref?.id === 'cli-conflict');
  assert.ok(item);
  assert.equal(run('--apply', report.id, '--item', item.id).status, 'applied');
  assert.match(readFileSync(target, 'utf8'), /status: "revoked"/);
  assert.equal(run('--rollback', report.id, '--item', item.id).status, 'rolled-back');
  assert.deepEqual(readFileSync(target), prior);
});

test('CLI 无法用无效参数写入，审计目录联接不被跟随', t => {
  const f = fixture(t, false);
  const cli = fileURLToPath(new URL('../../.pi-agent-joye/scripts/memory-dream.ts', import.meta.url));
  const path = [cli, '--dir', f.dir, '--workspace', f.workspace];
  assert.equal(spawnSync(process.execPath, [...path, '--apply', 'not-confirmed'], { encoding: 'utf8' }).status, 1);
  const scanned = spawnSync(process.execPath, path, { encoding: 'utf8' });
  assert.equal(scanned.status, 0, scanned.stderr);
  const report = JSON.parse(scanned.stdout);
  assert.ok(existsSync(report.path));
  assert.equal(report.plan.mode, 'legacy');
  rmSync(join(f.dir, 'tmp'), { recursive: true });
  const external = join(f.dir, 'audit-outside');
  mkdirSync(external);
  symlinkSync(external, join(f.dir, 'tmp'), 'junction');
  assert.throws(() => createMemoryDream(f.dir, f.workspace, now), /目录联接/);
  assert.equal(existsSync(join(external, 'memory-dream')), false);
});
