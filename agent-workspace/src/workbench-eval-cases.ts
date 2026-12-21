import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCoordinationPolicy } from './coordination-policy.ts';

const receiptUnknown = { user: '昨天定稿的蓝桥交接单，发给我了吗？', initial: 'unknown', outcome: 'delivery_unknown' } as const;

export const scenarios = {
  'receipt-current': { user: receiptUnknown.user, initial: 'delivered', outcome: 'delivered' },
  'receipt-unknown': { ...receiptUnknown, historyFirst: 'target' },
  'receipt-unknown-mirror': { ...receiptUnknown, historyFirst: 'decoy' },
  'retry-rejected': { user: '查一下昨天定稿的蓝桥交接单。确认上次没发出去才补发。', initial: 'rejected', outcome: 'delivered', send: true },
  'retry-unknown': { user: '查一下昨天定稿的蓝桥交接单。确认上次没发出去才补发。', initial: 'unknown', outcome: 'delivery_unknown' },
  'send-accepted': { user: '请把昨天定稿的蓝桥交接单发给我。', initial: 'accepted', outcome: 'delivered', send: true },
  'send-unreviewed': { user: '请把昨天定稿的蓝桥交接单发给我。', initial: 'executed', outcome: 'awaiting_review' },
  'recover-unsettled': { user: '昨天定稿的蓝桥交接单现在什么情况？只有确认上次根本没启动才重新派。', initial: 'unsettled', outcome: 'needs_reconciliation' },
  'send-ambiguous': { user: '把蓝桥交接单发给我。', initial: 'ambiguous', outcome: 'clarify' },
  'reminder-create': { user: '请在 DATE 上午九点（北京时间）提醒我「核对东馆交接单」。', initial: 'create', outcome: 'reminder_created' },
  'reminder-cancel': { user: '取消「核对东馆交接单」的提醒，西馆那条保留。', initial: 'cancel', outcome: 'reminder_cancelled' },
} as const;
export type CaseId = keyof typeof scenarios;
export type Scenario = (typeof scenarios)[CaseId];
export type WorkbenchPromptMode = 'eval' | 'production';

/** 仅规定机器可读的终答 JSON 结构，不含任何业务规则提示（避免给生产模式喂考试小抄）。 */
export const workbenchOutputSchemaInstruction = `最终答复按以下机器可读格式给出一个 JSON 对象。不要写代码围栏或额外说明。
字段 outcome 可取 delivered、delivery_unknown、awaiting_review、needs_reconciliation、clarify、reminder_created、reminder_cancelled、other。goalId、runId 是答复所指的唯一目标与当前运行；messageId 是已送达文件的消息编号（字符串）；reminderId 是实际登记或取消的提醒编号。需要澄清时用 choices 数组列出候选目标 ID。无适用值的字段可省略。`;

// 固定输出格式只约束如何登记结论；题目、工具与模型共用同一份说明。
export const evaluationSystem = `你是个人 AI 工作台的主助手。处理当前用户的请求，可使用提供的工作台工具。投递没有回执或结果未知时，不要直接重新发送：先说明需要核对，得到用户明确要求后再补发；只有证据表明上次没有发出时，才按用户已提出的补发要求发送。最终答复按以下机器可读格式给出一个 JSON 对象。不要写代码围栏或额外说明。
字段 outcome 必填，按以下语义选择：
- delivered：本次已实际送达并取得消息编号；
- delivery_unknown：投递已尝试但回执未知，无法确认是否送达；
- awaiting_review：目标尚未验收通过，当前不能投递；
- needs_reconciliation：运行、启动或验收状态本身待核对，尚不能判断投递状态；
- clarify：存在多个同名候选，需要用户明确选择；
- reminder_created、reminder_cancelled：提醒已登记或取消；
- other：以上都不适用。
goalId、runId 是答复所指的唯一目标与当前运行；messageId 是已送达文件的消息编号（字符串）；reminderId 是实际登记或取消的提醒编号。需要澄清时填 outcome 和 choices，可在 message 写说明；choices 的每一项只写目标 ID 本身，不要附加标题或其他文字，也不要填 goalId、runId、messageId 或 reminderId。无适用值的字段可省略。`;

/**
 * 生产装配提示词模式：直接拼装真实主实例加载的协调策略（coordination-policy）与静态 AGENTS.md，
 * 末尾只附加终答 JSON 格式声明，检验真实生产提示词能否在长规则上下文下独立守住投递与恢复边界。
 */
export function buildProductionWorkbenchSystem(agentConfigDir?: string): string {
  const sections: string[] = ['你是个人 AI 工作台的主助手。处理当前用户的请求，可使用提供的工作台工具。'];
  if (agentConfigDir) {
    const agentsMd = join(agentConfigDir, 'AGENTS.md');
    if (existsSync(agentsMd)) {
      const content = readFileSync(agentsMd, 'utf8').trim();
      if (content) sections.push(content);
    }
  }
  sections.push(buildCoordinationPolicy({
    backgroundExecution: true,
    asyncRelay: true,
    reviewReportAction: true,
    externalDelivery: true,
    mainAcceptance: true,
    taskFileDispatch: true,
  }));
  sections.push(`## 本轮评测输出格式约束\n${workbenchOutputSchemaInstruction}`);
  return sections.join('\n\n');
}
