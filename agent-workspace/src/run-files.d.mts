export interface FileArtifact { path: string; size: number; sha256: string }
export interface FileDiff {
  changed: Array<{path:string;before:string;after:string}>;
  added: Array<{path:string;sha256:string}>;
  removed: Array<{path:string;sha256:string}>;
  unchanged: number;
}
export function hash(data: string | Uint8Array): string;
export function immutable(path: string, value: unknown): void;
export function replace(path: string, value: unknown): void;
export function appendLine(path: string, value: unknown): void;
export function read(path: string): unknown;
export function artifact(path: string, cwd: string): FileArtifact;
export function baseline(cwd: string, excluded: string): Record<string,string>;
export function diffBaseline(before: Record<string,string>, after: Record<string,string>): FileDiff;
export interface GitSourceSnapshot {
  commit: string;
  tree: string;
  files: Array<{ path: string; sha256: string; mode: string }>;
}
export function gitSourceSnapshot(cwd: string): GitSourceSnapshot | undefined;
export function gitSourceSnapshotAsync(cwd: string): Promise<GitSourceSnapshot | undefined>;
