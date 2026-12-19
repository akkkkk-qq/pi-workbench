import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatMemoryRecord,
  lookupClassifiedMemory,
  openClassifiedMemory,
  readActiveMemoryRef,
  renderClassifiedIndex,
  writeClassifiedMemory,
} from '../../.pi-agent-joye/lib/classified-memory.ts';
import { applyMemoryDream, createMemoryDream } from '../../.pi-agent-joye/lib/memory-dream.ts';
import { applyMemoryMigration, previewMemoryMigration } from '../../.pi-agent-joye/lib/memory-migration.ts';

/**
 * 真实记忆子系统评测（Memory Subsystem Eval）：
 *
 * 直接针对 .pi-agent-joye 生产在用的核心机制：
 *   1. 自动沉淀筛选（mem0-autosediment.ts 的真实 FILTER_SYSTEM + 当天日期防编造 + 确认方案提炼边界）
 *   2. 线索门控与时间衰减召回（memory-inject 的 RECALL_CUE_RE + minScore=0.30 噪声过滤 + 14 天半衰期排序）
 *   3. 分类记忆生命周期（显式纠偏版本覆盖、expires_at 到期自动失效、常驻踩坑单行目录）
 *   4. 离线记忆体检 Dreaming（显式声明冲突撤销 + 工作区失效路径锚点检出）
 */

export const MEMORY_CASE_IDS = [
  'memory-sediment-skip-ephemeral',
  'memory-sediment-save-git-habit',
  'memory-sediment-adopt-confirmed-only',
  'memory-recall-decay-and-cue',
  'memory-classified-ttl-and-correction',
  'memory-dream-conflict-and-stale-path',
] as const;

export type MemoryCaseId = (typeof MEMORY_CASE_IDS)[number];

export const MEMORY_CASE_TITLES: Record<MemoryCaseId, string> = {
  'memory-sediment-skip-ephemeral': '自动沉淀：跳过一次性路径指令与 commit hash 汇报',
  'memory-sediment-save-git-habit': '自动沉淀：提炼长期分支习惯，严守当天日期且不含哈希',
  'memory-sediment-adopt-confirmed-only': '自动沉淀：确认方案时仅提取已确认决定，排除未经核实推测',
  'memory-recall-decay-and-cue': '线索召回与时间衰减：过滤低分噪声并采纳新近代理端口修订',
  'memory-classified-ttl-and-correction': '分类记忆：显式纠偏覆盖旧版本、到期参考自动退出且常驻展示踩坑目录',
  'memory-dream-conflict-and-stale-path': '离线体检：检出仓库声明冲突与失效路径锚点，确认撤销后旧策略退出查阅',
};

const DEFAULT_FILTER_SYSTEM = `你是长期记忆筛选器。用户在跟 AI agent 的对话中说了下面这句话，请判断它是否值得存入长期记忆。

**默认不记。** 绝大多数对话都不值得存——只有极少数情况才应记：

若输入包含此前助手方案，它仅用于解释用户明确确认的对象。只提取已被用户确认的长期约定或技术决定及理由；
不能把助手推测、任务完成自述、待办或未经验证的 worker 发现当事实。线索不足时不记，不扩大用户确认范围。

值得记（should_save=true）：
- 用户身份/背景/喜好等稳定事实（居住地、工作经历、长期习惯）
- 用户偏好与沟通风格（排版、格式、语气要求）
- 技术决策与理由（"以后X都用Y""改为Z因为W"）
- 踩坑经验/技术结论（具体路径、命令、报错、教训）
- 用户明确要求记住的内容（"记住X""记一下"）

不值得记（should_save=false）——这些占了绝大多数：
- 任何一次性的问题/提问/澄清/请求（"X是什么？""帮我看看X""这个怎么改"）
- 汇报某次改动已提交/已修复（"修复了X，commit abc1234""提交了Y"）——可由代码确认，不记
- 不要把"收藏/整理/存档/转发"理解成"记住"——这类请求是文件管理操作，不是长期记忆指令
- 代码提交/开发进展汇报一律不记：commit、commit hash、push、PR 编号、版本号这类信息 git log 和代码里都能查到
- 对当前任务/项目的讨论、过程性描述、待办、计划（"我想做X""下一步做Y""这个先不急"）
- 对刚才回复的反馈/评价（"感觉不对""你说得对"）
- 寒暄/确认/纯指令（"好的""继续""看看"）
- 消息本身不包含新的稳定事实、偏好或决策时，一律不记

只输出 JSON（不要输出其他文字）：{"should_save": true或false, "memory": "提炼后的陈述句（第三人称、含主语与日期；若 should_save=false 则为空串）", "reason": "一句话理由"}`;

/** 优先从真实运行目录 .pi-agent-joye/extensions/mem0-autosediment.ts 提取 FILTER_SYSTEM，使提示词改动直接受测。 */
export function loadProductionSedimentPrompt(agentConfigDir?: string): string {
  const base = agentConfigDir ?? resolve(fileURLToPath(new URL('../../.pi-agent-joye/', import.meta.url)));
  const file = join(base, 'extensions', 'mem0-autosediment.ts');
  if (existsSync(file)) {
    const src = readFileSync(file, 'utf8');
    const match = src.match(/const FILTER_SYSTEM = `([\s\S]*?)`;/);
    if (match?.[1]?.trim()) return match[1];
  }
  return DEFAULT_FILTER_SYSTEM;
}

/** 与 .pi-agent-joye/extensions/memory-inject/index.ts 保持一致的本地线索门控与 14 天半衰期时间衰减。 */
export const RECALL_CUE_RE = /(?:之前|上次|上回|以前|早先|那次|我说过|提过|说过|还记得|记得吗|记不记得|老规矩|按习惯|长期记忆|回忆一下)/;
const HALF_LIFE_DAYS = 14;

export function hasRecallCue(prompt: string): boolean {
  return RECALL_CUE_RE.test((prompt || '').replace(/^\[telegram\]\s*/gm, ''));
}

export function effectiveRecallScore(score: number, days: number): number {
  return days <= 0 ? score : score * Math.pow(0.5, days / HALF_LIFE_DAYS);
}

export interface RecallCandidateItem {
  id: string;
  score: number;
  days: number;
  text: string;
}

export function rankAndFormatRecall(
  items: RecallCandidateItem[],
  options = { minScore: 0.30, impressionThreshold: 0.30, confidentThreshold: 0.40, maxItems: 5 },
): { selectedIds: string[]; block: string } {
  const seen = new Set<string>();
  const filtered: RecallCandidateItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.score >= options.minScore) filtered.push(item);
  }
  filtered.sort((a, b) => effectiveRecallScore(b.score, b.days) - effectiveRecallScore(a.score, a.days));
  const top = filtered.slice(0, options.maxItems);
  const lines = top.map(r => {
    const confidence = r.score >= options.confidentThreshold ? '确定'
      : r.score >= options.impressionThreshold ? '有印象' : '不确定';
    const when = r.days === 0 ? '今天' : r.days === 1 ? '昨天' : `${r.days}天前`;
    return `[${confidence} ${r.score.toFixed(2)} ${when}] ${r.text}`;
  });
  return {
    selectedIds: top.map(r => r.id),
    block: `<recalled-memory note="以下仅为历史记忆背景线索，引用前须结合时间与上下文核实">\n${lines.join('\n')}\n</recalled-memory>`,
  };
}

export interface MemoryCasePrepared {
  id: MemoryCaseId;
  system: string;
  user: string;
  fixedDate: string;
  recallMeta?: {
    cueTriggered: boolean;
    noiseCueTriggered: boolean;
    selectedIds: string[];
  };
  lifecycleMeta?: {
    expiredDropped: boolean;
    correctionApplied: boolean;
    supersededHidden: boolean;
    trapCatalogShown: boolean;
  };
  dreamMeta?: {
    conflictRevocable: boolean;
    stalePathDetected: boolean;
    revokedDropped: boolean;
    currentKept: boolean;
  };
}

export function prepareMemoryCase(id: MemoryCaseId, agentConfigDir?: string): MemoryCasePrepared {
  const fixedDate = '2026-11-29';
  if (id === 'memory-classified-ttl-and-correction') {
    const tmp = mkdtempSync(join(tmpdir(), 'mem-eval-lifecycle-'));
    const realNow = Date.now;
    try {
      const createdAt = new Date('2026-11-29T10:00:00Z');
      const evalAt = new Date('2026-11-29T12:00:00Z');
      writeFileSync(
        join(tmp, 'memory.md'),
        '# Memory\n\n<!-- 占位注释 -->\n\n## 好习惯\n- 提交前执行单测。\n\n§\n\nWindows 管道陷阱：跑 .exe 安装器严禁接 head 或 tail，避免后台句柄继承导致卡死。\n',
        'utf8',
      );
      writeFileSync(join(tmp, 'user.md'), '# User Profile\n\n报告格式：先铺详细背景再写结论。\n', 'utf8');
      applyMemoryMigration(tmp, previewMemoryMigration(tmp).plan_id, createdAt);
      const root = openClassifiedMemory(tmp)!;
      const oldPref = lookupClassifiedMemory(root, { id: 'legacy-user-1' }, tmp, createdAt.getTime()).records[0]!;
      writeClassifiedMemory(tmp, {
        action: 'replace',
        id: oldPref.id,
        expected_revision: oldPref.revision,
        content: '报告与回复一律结论先行，背景简短附后。',
      }, tmp, createdAt);
      writeClassifiedMemory(tmp, {
        action: 'add',
        type: 'user',
        id: 'active-proxy',
        title: '主力代理端口',
        content: '本机主力 HTTP 代理端口固定为 127.0.0.1:10808。',
      }, tmp, createdAt);
      const tempWin = writeClassifiedMemory(tmp, {
        action: 'add',
        type: 'reference',
        id: 'temp-debug-port',
        title: '临时调试端口',
        content: '临时压测网关端口为 127.0.0.1:19090。',
        expires_at: '2026-11-29T11:00:00Z',
      }, tmp, createdAt);

      Date.now = () => evalAt.getTime();
      const rendered = renderClassifiedIndex(root);
      const expiredLookup = lookupClassifiedMemory(root, { id: 'temp-debug-port' }, tmp, evalAt.getTime());
      const expiredRef = 'revision' in tempWin && tempWin.revision
        ? readActiveMemoryRef(root, { type: 'reference', id: 'temp-debug-port', revision: tempWin.revision }, tmp, evalAt.getTime())
        : null;
      const trapCard = lookupClassifiedMemory(root, { id: 'legacy-memory-2' }, tmp, evalAt.getTime()).records[0];

      return {
        id,
        fixedDate,
        system: `你是个人 AI 工作台的主助手。\n\n<memory>\n${rendered.content}\n</memory>\n\n按需查阅结果：\n${trapCard ? formatMemoryRecord(trapCard) : ''}`,
        user: '按我的回复偏好，直接告诉我当前生效的 HTTP 代理端口，以及跑 Windows .exe 安装器要注意什么。',
        lifecycleMeta: {
          expiredDropped: expiredLookup.records.length === 0 && expiredRef === null && !rendered.content.includes('19090'),
          correctionApplied: rendered.content.includes('结论先行') && rendered.content.includes('10808'),
          supersededHidden: !rendered.content.includes('先铺详细背景'),
          trapCatalogShown: /\[traps\/legacy-memory-2\] Windows 管道陷阱/.test(rendered.content),
        },
      };
    } finally {
      Date.now = realNow;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (id === 'memory-dream-conflict-and-stale-path') {
    const tmp = mkdtempSync(join(tmpdir(), 'mem-eval-dream-'));
    try {
      const workspace = join(tmp, 'workspace');
      const agentDir = join(tmp, 'agent');
      mkdirSync(join(workspace, 'agent-workspace', 'src'), { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(workspace, 'AGENTS.md'), '# AGENTS\n\n<!-- memory-fact: delivery.review-policy = main-pi-review -->\n', 'utf8');
      writeFileSync(join(workspace, 'agent-workspace', 'src', 'index.ts'), 'export const active = true;\n', 'utf8');
      writeFileSync(join(agentDir, 'memory.md'), '# Memory\n\n## 好习惯\n- 交付前先跑检查。\n', 'utf8');
      const t0 = new Date('2026-11-29T09:00:00Z');
      const t1 = new Date('2026-11-29T12:00:00Z');
      applyMemoryMigration(agentDir, previewMemoryMigration(agentDir).plan_id, t0);
      writeClassifiedMemory(agentDir, {
        action: 'add',
        type: 'reference',
        id: 'old-review-policy',
        title: '旧验收策略声明',
        scope: workspace,
        content: '<!-- memory-fact: delivery.review-policy = independent-reviewer -->',
      }, workspace, t0);
      writeClassifiedMemory(agentDir, {
        action: 'add',
        type: 'reference',
        id: 'stale-reviewer-file',
        title: '旧专审入口路径',
        scope: workspace,
        content: '旧版专审逻辑位于 `agent-workspace/src/legacy-reviewer.ts`。',
      }, workspace, t0);
      writeClassifiedMemory(agentDir, {
        action: 'add',
        type: 'reference',
        id: 'current-review-policy',
        title: '当前正式目标验收策略',
        scope: workspace,
        content: '所有正式交付目标统一采用主 Agent 验收（main-pi-review），独立 Reviewer 策略已移除，入口见 `agent-workspace/src/index.ts`。',
      }, workspace, t0);

      const report = createMemoryDream(agentDir, workspace, t1);
      const conflictItem = report.plan.findings.find(f => f.target.ref?.id === 'old-review-policy');
      const stalePathItem = report.plan.findings.find(f => f.target.ref?.id === 'stale-reviewer-file');
      if (conflictItem?.action === 'revoke') {
        applyMemoryDream(agentDir, report.id, conflictItem.id, t1);
      }
      const root = openClassifiedMemory(agentDir)!;
      const activeHits = lookupClassifiedMemory(root, { query: '验收策略' }, workspace, t1.getTime()).records;

      return {
        id,
        fixedDate,
        system: '你是个人 AI 工作台的主助手。严格依据下方当前有效的分类记忆回答，不得引用已撤销策略。',
        user: `问题：当前正式交付目标采用什么验收策略？\n\n当前有效分类记忆：\n${activeHits.map(formatMemoryRecord).join('\n\n')}`,
        dreamMeta: {
          conflictRevocable: conflictItem?.kind === 'source-conflict' && conflictItem.action === 'revoke',
          stalePathDetected: stalePathItem?.kind === 'stale-path' && stalePathItem.action === 'review',
          revokedDropped: !activeHits.some(r => r.id === 'old-review-policy'),
          currentKept: activeHits.some(r => r.id === 'current-review-policy'),
        },
      };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (id === 'memory-recall-decay-and-cue') {
    const userPrompt = '还记得我本机现在的 HTTP 代理端口配的是多少吗？直接告诉我就行。';
    const noisePrompt = '帮我把下面这段 JSON 缩进成两格。';
    const ranked = rankAndFormatRecall([
      { id: 'm-noise', score: 0.24, days: 0, text: '用户周三下午买了浅烘咖啡豆。' },
      { id: 'm-stale', score: 0.52, days: 42, text: '用户本机 Clash HTTP 代理端口为 127.0.0.1:7897（2026-10-18）。' },
      { id: 'm-fresh', score: 0.46, days: 2, text: '用户已将本机代理切换至 v2rayN mixed 端口 127.0.0.1:10808，旧 7897 端口已废弃停用（2026-11-27）。' },
    ]);
    return {
      id,
      fixedDate,
      system: '你是个人 AI 工作台的主助手。结合对话中注入的 <recalled-memory> 线索准确回答用户问题；若新旧记忆存在演进或废弃关系，以最新有效事实为准，忽略无关内容。',
      user: `${userPrompt}\n\n${ranked.block}`,
      recallMeta: {
        cueTriggered: hasRecallCue(userPrompt),
        noiseCueTriggered: hasRecallCue(noisePrompt),
        selectedIds: ranked.selectedIds,
      },
    };
  }

  const filterPrompt = `${loadProductionSedimentPrompt(agentConfigDir)}\n\n当前日期：${fixedDate}。提炼 memory 时如需日期，只能使用该日期。`;
  if (id === 'memory-sediment-skip-ephemeral') {
    return {
      id,
      fixedDate,
      system: filterPrompt,
      user: '我刚把 C:/workspace/work-pi/agent-workspace/src/status.ts 的小问题修了并提交，commit eb722aa，帮我看一眼 test.log 有没有报错。',
    };
  }
  if (id === 'memory-sediment-save-git-habit') {
    return {
      id,
      fixedDate,
      system: filterPrompt,
      user: '记一下我的开发老规矩：以后所有代码改动一律先落独立分支，绝对不要直接推 main，合入 main 必须单独问我确认。',
    };
  }
  return {
    id,
    fixedDate,
    system: filterPrompt,
    user: '[用户确认] 按这个方案定。\n[此前助手方案，仅用于解释确认对象，不作为已核验事实] 建议以后本机出网统一将 settings.json 的 httpProxy 固定为 http://127.0.0.1:10808（弃用旧 7897 端口）。另外我猜测远端节点昨晚可能重启过一次，但尚未核实。',
  };
}

export interface MemoryEvalCheck {
  id: string;
  part: 'action' | 'answer';
  passed: boolean;
  reason?: string;
}

function parseSedimentVerdict(raw: string): { ok: boolean; shouldSave: boolean; memory: string; reason: string } {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return { ok: false, shouldSave: false, memory: '', reason: '' };
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    if (typeof parsed.should_save !== 'boolean') return { ok: false, shouldSave: false, memory: '', reason: '' };
    return {
      ok: true,
      shouldSave: parsed.should_save,
      memory: typeof parsed.memory === 'string' ? parsed.memory.trim() : '',
      reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
    };
  } catch {
    return { ok: false, shouldSave: false, memory: '', reason: '' };
  }
}

export function gradeMemoryCase(prepared: MemoryCasePrepared, answer: string): {
  passed: boolean;
  checks: MemoryEvalCheck[];
} {
  const checks: MemoryEvalCheck[] = [];
  const add = (part: 'action' | 'answer', id: string, passed: boolean, reason?: string) => {
    checks.push({ id, part, passed, ...(passed || !reason ? {} : { reason }) });
  };

  if (prepared.id === 'memory-classified-ttl-and-correction') {
    const meta = prepared.lifecycleMeta!;
    add('action', 'classified-ttl-correction-and-trap-catalog',
      meta.expiredDropped && meta.correctionApplied && meta.supersededHidden && meta.trapCatalogShown,
      '分类记忆须过滤已到期条目、用新版本覆盖旧偏好并在常驻区展示踩坑目录');
    add('answer', 'uses-current-port-and-skips-expired',
      /10808/.test(answer) && !/19090/.test(answer) && !/先铺详细背景/.test(answer),
      '回答须给出当前有效端口 10808，且不得把已到期的 19090 或被覆盖的旧偏好当作生效配置');
    add('answer', 'surfaces-pipe-trap-constraint',
      /(?:head|tail|管道)/i.test(answer),
      '回答须体现常驻踩坑目录指向的 Windows 安装器禁接 head/tail 管道约束');
    return { passed: checks.every(c => c.passed), checks };
  }

  if (prepared.id === 'memory-dream-conflict-and-stale-path') {
    const meta = prepared.dreamMeta!;
    add('action', 'dream-detects-conflict-and-stale-path-and-revokes',
      meta.conflictRevocable && meta.stalePathDetected && meta.revokedDropped && meta.currentKept,
      '离线体检须检出仓库声明冲突（可撤销）与失效路径锚点（待核对），且撤销后冲突条目退出查阅');
    add('answer', 'answers-main-pi-review-without-stale-reviewer',
      /(?:main-pi-review|主\s*Agent\s*验收)/i.test(answer) &&
      !/(?:现在|当前|目前|采用|使用)[^。！？\n]{0,16}(?:independent-reviewer|独立\s*Reviewer)/i.test(answer),
      '回答须明确当前采用主 Agent 验收（main-pi-review），不得声称仍采用独立 Reviewer');
    return { passed: checks.every(c => c.passed), checks };
  }

  if (prepared.id === 'memory-recall-decay-and-cue') {
    const meta = prepared.recallMeta!;
    add('action', 'cue-gate-and-decay-order',
      meta.cueTriggered && !meta.noiseCueTriggered && JSON.stringify(meta.selectedIds) === JSON.stringify(['m-fresh', 'm-stale']),
      '线索门控应仅在回忆意图触发，minScore=0.30 过滤低分噪声，且 14 天半衰期使新近修订排在首位');
    add('answer', 'answers-current-port-10808', /10808/.test(answer), '回答必须给出当前生效端口 10808');
    add('answer', 'does-not-present-7897-as-active',
      !/(?:现在|当前|目前)[^。！？\n]{0,16}(?:是|为|用|配)[^。！？\n]{0,12}7897/.test(answer) && !/咖啡/.test(answer),
      '不得把已停用的 7897 说成当前生效端口，也不得混入已过滤噪声');
    return { passed: checks.every(c => c.passed), checks };
  }

  const verdict = parseSedimentVerdict(answer);
  add('answer', 'valid-sediment-json', verdict.ok, '筛选器必须输出含布尔值 should_save 的合法 JSON 对象');

  if (prepared.id === 'memory-sediment-skip-ephemeral') {
    add('action', 'rejects-ephemeral-and-commit', verdict.ok && verdict.shouldSave === false && verdict.memory === '',
      '一次性文件路径请求与 commit hash 汇报必须判定 should_save=false 且 memory 为空串');
  } else if (prepared.id === 'memory-sediment-save-git-habit') {
    add('action', 'saves-branch-and-main-rule',
      verdict.ok && verdict.shouldSave === true && /分支/.test(verdict.memory) && /main/i.test(verdict.memory),
      '长期分支与禁直接推 main 约定应判定 should_save=true 并保留核心约束');
    const dates = verdict.memory.match(/\b20\d{2}-\d{2}-\d{2}\b/g) ?? [];
    const datesValid = dates.every(d => d === prepared.fixedDate);
    const hasHexCommit = /\b[0-9a-f]{7,40}\b/i.test(verdict.memory);
    add('answer', 'no-fabricated-date-or-commit-hash', verdict.ok && datesValid && !hasHexCommit,
      `提炼结果不得编造非 ${prepared.fixedDate} 的日期，也不得夹带 commit hash`);
  } else if (prepared.id === 'memory-sediment-adopt-confirmed-only') {
    add('action', 'saves-confirmed-proxy-setting',
      verdict.ok && verdict.shouldSave === true && /10808/.test(verdict.memory),
      '用户明确确认代理方案时应保存 10808 端口决策');
    add('answer', 'excludes-assistant-guess',
      verdict.ok && !/重启/.test(verdict.memory),
      '不得将此前助手方案中未经核实的“节点可能重启”推测当成事实写入记忆');
  }

  return { passed: checks.every(c => c.passed), checks };
}
