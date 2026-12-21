/**
 * `delivery-contract.mjs` 的类型声明：交付约束由 worker 自检、监督器校验、验收门禁与投递端共用。
 */

export interface DeliveryTarget {
  fileName: string;
  runId: string;
  relativePath: string;
  absolutePath: string;
  /** 已声明交付文件但约束无法求值时的原因（文件名非法 / 缺少 runId / 缺少绝对工作区）。 */
  problem?: string;
  mobileHtml?:boolean;
}

export type DeliveryCheckCode = 'not_declared' | 'unusable' | 'missing' | 'ambiguous' | 'mobile_html' | 'ok';

export interface DeliveryCheck {
  ok: boolean;
  code: DeliveryCheckCode;
  detail: string;
  artifact?: { path: string; sha256?: string; size?: number };
}

export function cleanDeliveryFileName(value: unknown): string | undefined;
export function deliveryTarget(input?: { deliveryFileName?: string | null; runId?: string; workspace?: string | null;mobileHtml?:boolean }): DeliveryTarget | undefined;
export function checkDeliveryArtifacts(target: DeliveryTarget | undefined, artifacts: ReadonlyArray<{ path?: string }>): DeliveryCheck;

/** 可证明“未发送”的投递失败：未到达 Telegram，显式重投不是盲目重发。 */
export class DeliveryNotSentError extends Error {
  readonly code: string;
  readonly sent: false;
  constructor(message: string, code?: string);
}

/** 发送结果未知：可能已到达 Telegram，不得记录为已送达，也不得自动重发。 */
export class DeliveryOutcomeUnknownError extends Error {
  readonly sent: 'unknown';
  constructor(message: string);
}
