interface UserEntry {type: string; id: string; message?: unknown}
interface UserSession {getSessionId(): string; getBranch(): readonly UserEntry[]}

/** 来源取自真实分支，不接受工具参数自报消息 ID；后台回流没有新增用户授权。 */
export function requirementSource(session: UserSession, foreground: boolean, requirement: string): string {
  if (!foreground) throw Error('补充要求只能来自已就绪主 Pi 的前台用户回合');
  const entry = session.getBranch().filter(entry => {
    const message = entry.message;
    return entry.type === 'message' && typeof message === 'object' && message !== null && 'role' in message && message.role === 'user';
  }).at(-1);
  const message = entry?.message;
  if (!entry?.id || !session.getSessionId() || typeof message !== 'object' || message === null || !('content' in message)) throw Error('缺少当前可信用户消息身份');
  const content = message.content;
  const userText = typeof content === 'string' ? content : Array.isArray(content) ? content.flatMap((part: unknown) =>
    typeof part === 'object' && part !== null && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string' ? [part.text] : []).join('\n') : '';
  if (!requirement.trim() || !userText.includes(requirement)) throw Error('补充必须引用当前用户消息的原文，不能使用助手或后台内容');
  return JSON.stringify([session.getSessionId(), entry.id]);
}
