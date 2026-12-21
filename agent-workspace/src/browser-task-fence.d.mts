export type BrowserTaskBinding={kind:'legacy'|'goal'|'delegation';databasePath:string};
export function browserTaskDatabase(kind:'legacy'|'goal'|'delegation',env?:NodeJS.ProcessEnv):string;
export function browserEndStateForStatus(status:string,kind:'legacy'|'goal'|'delegation',phase?:string,cancelRequested?:boolean):'completed'|'cancelled'|'failed'|'phase_ended'|undefined;
export function browserTaskFence(task:string,run:string,binding?:BrowserTaskBinding):'task_ended'|'stale_run'|'task_source_unavailable'|undefined;
export function assertBrowserNativeResume(space:Record<string,any>,base:string):void;
