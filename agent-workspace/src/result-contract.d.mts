/**
 * `result-contract.mjs` 的类型声明：worker 结果契约由 worker 自检、监督器校验与测试共用。
 */

export interface ContractResult {
  ok: boolean;
  errors: string[];
  /** 身份匹配的失败声明：契约不认为有格式错误，但调用方必须按失败收据处理。 */
  declined?: { reason: string; error: string };
}

/** 执行者可声明的失败类别（`error` 之外沿用上游 Python 协议的边界分类）。 */
export const FAILURE_REASONS: ReadonlySet<string>;

export interface ArtifactResult extends ContractResult {
  artifacts: Array<{ path: string; sha256: string; size: number }>;
}

export interface InheritedArtifact { path: string; sha256: string; mode?: 'preserve' | 'revise' }
export function inheritanceProblem(declared: InheritedArtifact | undefined, artifact: { path: string; sha256: string }): string | undefined;

export function typeName(value: unknown): string;
/** 只归一表述方式（如字符串数组形式的 summary），不放宽身份与产物要求。 */
export function normalizeBusiness<T>(business: T): T;
export function validateBusiness(phase: string, business: unknown, expected?: { taskId?: string; runId?: string; review?: {policyVersion:number;standardsVersion:number;artifactHash:string;criteria:Array<{id?:string;required?:boolean}>} }): ContractResult;
export function validateArtifacts(
  phase: string,
  business: { artifacts?: unknown },
  options: { cwd: string; dir: string; baselineFile?: string; inherited?: InheritedArtifact[] },
): ArtifactResult;
export function readBaseline(path?: string): Record<string, string> | undefined;
export function formatContractErrors(errors: string[]): string;
