export const EGO_JUNCTION: string;
export const RESULT_MARKER: string;

export class EgoNotFoundError extends Error {
  searched: string[];
  constructor(searched: string[]);
}

export class EgoScriptError extends Error {
  detail: unknown;
  constructor(message: string, detail?: unknown);
}

export function resolveEgoBinary(options?: {
  envPath?: string;
  platform?: string;
  home?: string;
  exists?: (path: string) => boolean;
}): { path: string; source: 'path' | 'junction' };

export type EgoRunResult = {
  ok: boolean;
  exitCode: number | null;
  result: any;
  stdout: string;
  stderr: string;
  durationMs: number;
};

export function createEgoRunner(options: {
  binary: string;
  spawnImpl?: (...args: any[]) => any;
  timeoutMs?: number;
  tmpRoot?: string;
  retainScripts?: boolean;
  maxOutputBytes?: number;
}): (source: string, options?: { signal?: AbortSignal }) => Promise<EgoRunResult>;

export type EgoSpace = { spaceId: number; name: string; ownership: string; labels: string[] };

export type EgoCancelReceipt = {
  outcome: 'cancelled';
  landedState: 'closed' | 'unknown';
  reason: string;
  confirmationSource: 'space-absent' | 'timed_out';
  browserGone: boolean;
  pendingPreserved: boolean;
  definitiveMs: number;
};

export function createEgoAdapter(options: {
  runner: (source: string, options?: { signal?: AbortSignal }) => Promise<EgoRunResult>;
}): {
  openSpace(name: string): Promise<EgoSpace>;
  goto(spaceId: number, url: string, options?: { label?: string }): Promise<{ spaceId: number; label: string; url: string }>;
  snapshot(spaceId: number, options?: { label?: string }): Promise<{ spaceId: number; snapshot: string }>;
  handOff(spaceId: number): Promise<{ spaceId: number; ownership: string }>;
  cancel(spaceId: number, options?: { keep?: string[]; now?: () => number }): Promise<EgoCancelReceipt>;
  listSpaces(): Promise<Array<{ id: number; name: string; ownership: string }>>;
};
