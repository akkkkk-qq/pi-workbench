export type EgoIdentity={task_id:string;run_id:string;owner_session_id:string;source:{kind:string;databasePath?:string}};
export type EgoBinding={task_id:string;run_id:string;owner_session_id:string;source_json:string;token:string;state:'intent'|'bound'|'needs_reconciliation';space_id:string|null;space_name:string|null;terminal_reason:string|null;cleanup_state:'none'|'intent'|'done'|'unknown';cleanup_receipt_json:string|null;observed_ownership:string|null;ownership_observed_at:string|null;return_event_at:string|null;return_event_id:string|null;handoff_at:string|null;created_at:string;updated_at:string};
export class EgoTaskRegistry {
  constructor(path:string);
  close():void;
  current(identity:EgoIdentity):EgoBinding|null;
  assertActive(identity:EgoIdentity):void;
  reserve(identity:EgoIdentity):{binding:EgoBinding;mayCreate:boolean};
  bind(identity:EgoIdentity,token:string|undefined,spaceId:string|undefined):EgoBinding;
  reconcileRecycledSpace(identity:EgoIdentity,token:string|undefined,spaceId:string|undefined,liveSpaces:Array<{id:number;name:string;ownership:string}>):EgoBinding;
  markUnknown(identity:EgoIdentity,token:string|undefined):EgoBinding;
  list():EgoBinding[];
  end(identity:EgoIdentity,token:string|undefined):EgoBinding;
  claimCleanup(token:string):boolean;
  cleanupResult(token:string,state:'none'|'done'|'unknown',evidence?:object):void;
  observeAbsent(token:string):void;
  observeOwnership(token:string,ownership:string,at:string):{previous:string|null;returnAt:string|null}|null;
  markReturnRaised(token:string,returnAt:string,eventId:string):boolean;
  markHandoff(token:string,at:string):void;
}
