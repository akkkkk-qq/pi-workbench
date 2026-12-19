import type {EgoBinding} from './ego-task-registry.mjs';
import type {RelayEvent} from './relay-inbox.ts';

/** 持久 Relay 里 ego 原生交还事件的 subject 前缀；后面接空间登记 token。 */
export const EGO_RETURN_PREFIX='ego-return:';

export function egoReturnSubject(token:string):string {
  if(!token.trim())throw Error('ego 接回事件缺少登记 token。');
  return `${EGO_RETURN_PREFIX}${token}`;
}
export function egoReturnToken(subject:string):string|undefined {
  return subject.startsWith(EGO_RETURN_PREFIX)?subject.slice(EGO_RETURN_PREFIX.length):undefined;
}

/**
 * 接回事件只在原登记仍活跃、ownership 最近一次观察为 agent、且事件属于原 return 时有效。
 * 主会话变化时不自动领取旧登记；跨会话恢复不在本路径。
 */
export function egoReturnValid(event:RelayEvent,binding:EgoBinding|undefined,sessionId:string|undefined):boolean {
  if(egoReturnToken(event.subject)===undefined||!binding)return false;
  try {
    const source=JSON.parse(binding.source_json) as {kind?:string};
    return source.kind==='main'&&binding.state==='bound'&&Boolean(binding.space_id)&&Boolean(binding.space_name)&&
      !binding.terminal_reason&&binding.cleanup_state==='none'&&
      binding.run_id===binding.owner_session_id&&binding.owner_session_id===sessionId&&
      event.runId===binding.owner_session_id&&event.revision===binding.return_event_at&&
      binding.observed_ownership==='agent'&&
      (binding.return_event_id===event.id||binding.return_event_id===null);
  }catch{return false;}
}

/** 只给主 Agent 的控制权变化提示；恢复动作仍由模型按官方 skill 核对后执行。 */
export function renderEgoReturn(event:RelayEvent,binding:EgoBinding|undefined):string {
  if(!binding)return `[ego 接回] 事件 ${event.id} 对应的空间登记已不存在。保留人工核查，不自动新建或恢复空间。`;
  const repeated=event.recoveryCount>0?'这是再次接回；先核对已完成的步骤，只补未完成部分。':'';
  return `[ego 接回] 原任务 ${binding.task_id} / run ${binding.run_id} 的空间 ${binding.space_name}（ID ${binding.space_id}）ownership 已回到 agent（观察到 agentDelegatedToUser，或此前发出过接管请求）。event_id=${event.id}\n`+
    `这是控制权变化的观察，不是任务成功，也不等于用户授权。先调用 ego 官方 listTaskSpaces() 核对同一 ID/name 和当前 ownership：只有 ownership=agent 才按 ID 恢复；若仍为 user/agentDelegatedToUser 或状态不明，保留现场并用 send_to_user 询问用户，不 claim/takeover 用户空间。恢复前检查页面和未知提交，只继续原任务剩余步骤；未知提交不重放。${repeated}完成后用 task_event_finish 保存证据；正式目标仍走原验收和投递协议。`;
}
