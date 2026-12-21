import type {RunnerRequest,RunnerReceipt} from './evidence-runner.ts';
type DisplayRequest=Pick<RunnerRequest,'taskId'|'runId'|'phase'|'dir'|'goalTitle'>;
type DisplayReceipt=Pick<RunnerReceipt,'taskId'|'runId'|'phase'|'exitCode'|'reason'>;
export function createWorkerPresentation(request:DisplayRequest,host:{paneId:string;workspaceId:string},options?:{
 transport?:(args:string[])=>Promise<unknown>;env?:Record<string,string|undefined>;diagnostic?:(message:string)=>void;
}):{start():Promise<void>;finish(receipt:DisplayReceipt|null):Promise<void>};
