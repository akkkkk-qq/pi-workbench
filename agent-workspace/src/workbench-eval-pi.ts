import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ToolDefinition } from '@earendil-works/pi-coding-agent';

export class TurnError extends Error {
  constructor(readonly kind: 'budget' | 'infrastructure', message: string, readonly turns: number) { super(message); }
}
export interface PlayOptions {
  cwd: string; model: string; agentConfigDir: string; tools: ToolDefinition[]; user: string; system: string; timeoutMs: number; maxTurns: number;
  /** 允许生产工具（如 goal_review_submit）通过 terminate:true 静默结束当前回合。 */
  allowToolTermination?: boolean;
  onToolRequest?: (request: { callId: string; name: string }) => void;
}

export async function playPiTurn(o: PlayOptions) {
  const split = o.model.indexOf('/');
  if (split <= 0 || !Number.isInteger(o.maxTurns) || o.maxTurns < 1 || !(o.timeoutMs > 0)) throw new TurnError('infrastructure', '模型标识或预算无效', 0);
  const deadline = AbortSignal.timeout(o.timeoutMs);
  const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off' });
  const loader = new DefaultResourceLoader({ cwd: o.cwd, agentDir: o.cwd, settingsManager: settings, noExtensions: true,
    disabledBuiltinExtensions: ['mcp'], noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    systemPromptOverride: () => o.system, appendSystemPromptOverride: () => [] });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  let turns = 0, exhausted = false;
  const abort = () => { void session?.abort(); };
  try {
    await loader.reload();
    const runtime = await ModelRuntime.create({ authPath: join(o.agentConfigDir, 'auth.json'), modelsPath: join(o.agentConfigDir, 'models.json'),
      modelsStorePath: join(o.cwd, 'models-store.json'), refreshOnCreate: false, allowModelNetwork: false, signal: deadline });
    const model = runtime.getModel(o.model.slice(0, split), o.model.slice(split + 1));
    if (!model) throw new TurnError('infrastructure', '指定模型在配置中不可用', turns);
    // 从实际发往模型的回合计数；包括最终回答，首次超过上限即在出网前中止。
    const stream = runtime.streamSimple.bind(runtime);
    runtime.streamSimple = (m, context, options) => {
      if (deadline.aborted || turns >= o.maxTurns) { exhausted = true; throw Error('eval-budget'); }
      turns++;
      return stream(m, context, { ...options, maxRetries: 0 });
    };
    const names = o.tools.map(t => t.name).sort();
    const created = await createAgentSession({ cwd: o.cwd, agentDir: o.cwd, modelRuntime: runtime, model, tools: names, customTools: o.tools,
      resourceLoader: loader, sessionManager: SessionManager.inMemory(o.cwd), settingsManager: settings });
    session = created.session;
    if (created.modelFallbackMessage || JSON.stringify(session.getActiveToolNames().sort()) !== JSON.stringify(names) || loader.getExtensions().extensions.length) {
      throw new TurnError('infrastructure', '模型或工具集合与评测配置不一致', turns);
    }
    deadline.addEventListener('abort', abort, { once: true }); deadline.throwIfAborted();
    session.subscribe(event => {
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        for (const item of event.message.content) if (item.type === 'toolCall') o.onToolRequest?.({ callId: item.id, name: item.name });
      }
    });
    await session.prompt(o.user);
    if (exhausted || deadline.aborted) throw new TurnError('budget', '模型回合或墙钟预算耗尽', turns);
    const last = session.messages.at(-1);
    if (o.allowToolTermination && last?.role === 'toolResult') {
      const assistants = session.messages.filter(m => m.role === 'assistant');
      const lastAssistant = assistants.at(-1);
      if (!lastAssistant || `${lastAssistant.provider}/${lastAssistant.model}` !== o.model || lastAssistant.errorMessage) {
        const code = lastAssistant?.errorMessage?.match(/\b(?:401|403|429|5\d\d)\b/)?.[0];
        throw new TurnError('infrastructure', `工具终止前未取得有效模型响应${code ? `（HTTP ${code}）` : ''}`, turns);
      }
      const answer = assistants.flatMap(m => m.content.flatMap(c => c.type === 'text' ? [c.text] : [])).join('\n').trim();
      return { model: o.model, answer, turns, terminatedByTool: true };
    }
    if (last?.role !== 'assistant' || `${last.provider}/${last.model}` !== o.model || last.stopReason !== 'stop') {
      const code = last?.role === 'assistant' ? last.errorMessage?.match(/\b(?:401|403|429|5\d\d)\b/)?.[0] : undefined;
      throw new TurnError('infrastructure', `未取得指定模型的完整终答${code ? `（HTTP ${code}）` : ''}`, turns);
    }
    const answer = last.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n').trim();
    if (!answer) throw new TurnError('infrastructure', '模型终答为空', turns);
    return { model: o.model, answer, turns, terminatedByTool: false };
  } catch (e) {
    if (deadline.aborted || exhausted) throw new TurnError('budget', '模型回合或墙钟预算耗尽', turns);
    if (e instanceof TurnError) throw e;
    // 第三方异常可能包含认证头、请求正文或模型思考，只导出有限状态码。
    const code = String(e).match(/\b(?:401|403|429|5\d\d)\b/)?.[0];
    throw new TurnError('infrastructure', `Pi 回合未完成${code ? `（HTTP ${code}）` : ''}`, turns);
  } finally { deadline.removeEventListener('abort', abort); session?.dispose(); }
}
