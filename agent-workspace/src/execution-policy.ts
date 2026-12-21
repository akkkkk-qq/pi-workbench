import {readFileSync} from 'node:fs';

/** 新任务的默认派活方式；旧任务以各自 goal 的 dispatch_mode 为准。 */
export type DispatchMode = 'finite' | 'herdr-direct';

export interface ExecutionPolicy {
  maxConcurrent: number;
  defaultDispatchMode: DispatchMode;
}

export function readExecutionPolicy(path: string): ExecutionPolicy {
  const config: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw Error('workbench 配置必须是对象');
  if (!('execution' in config)) return {maxConcurrent: 2, defaultDispatchMode: 'finite'};
  const execution = config.execution;
  if (typeof execution !== 'object' || execution === null || Array.isArray(execution) ||
    Object.keys(execution).some(key => key !== 'maxConcurrent' && key !== 'defaultDispatchMode') || !('maxConcurrent' in execution) ||
    typeof execution.maxConcurrent !== 'number' || !Number.isInteger(execution.maxConcurrent) ||
    execution.maxConcurrent < 1 || execution.maxConcurrent > 16) throw Error('execution.maxConcurrent 必须是 1 至 16 的整数');
  const defaultDispatchMode = 'defaultDispatchMode' in execution ? execution.defaultDispatchMode : 'finite';
  if (defaultDispatchMode !== 'finite' && defaultDispatchMode !== 'herdr-direct') {
    throw Error('execution.defaultDispatchMode 必须是 finite 或 herdr-direct');
  }
  return {maxConcurrent: execution.maxConcurrent, defaultDispatchMode};
}

/** 兼容旧调用；只取容量上限。 */
export function readExecutionLimit(path: string): number {
  return readExecutionPolicy(path).maxConcurrent;
}
