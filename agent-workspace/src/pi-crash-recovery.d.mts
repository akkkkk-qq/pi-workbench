import type {ProcessProbe} from './process-identity.ts';
export class PiCrashRecovery {
  constructor(controlDir:string,options?:{budget?:number;backoffMs?:number;reset?:boolean;probe?:ProcessProbe;statusPath?:string});
  record():{attempts:number;stopped:number;child_json:string|null;attention:string|null};
  beginLaunch(instanceId:string):string;launchFailed(token:string):void;
  bind(pid:number,token?:string):void;exited(pid:number,token?:string):void;stop(reason:string):void;attention(reason:string):void;
  prepare(evidence:unknown,session:unknown):{attempt:number;delayMs:number};
  ready():void;report(status:string):void;close():void;
}
export function crashSession(controlDir:string,record:{instanceId:string;pid:number;spawnedAtMs:number}):{sessionId:string;sessionFile:string;sessionDir:string};
