import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export const PATCH_ID = 'work-pi-runtime-control-v1';
export const BASELINES = {
  piVersion: '0.85.1', bridgeVersion: '0.45.0',
  files: {
    'pi/dist/core/agent-session.js': 'fb8a3981c20c8c0bbd42231b1c99a10335fb3858b659056b341954de9cfa467f',
    'pi/node_modules/@earendil-works/pi-agent-core/dist/agent.js': 'd84351e451b9fef40fe2532c446aca90d26a4be9038b2d77d3d45dd6eab21d41',
    'pi/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js': '6732a1c65c09577d2ffcb716b48e4f4673e57e3e333f10ebfce5132d82e4d7a2',
    'pi/dist/bundle/chunks/chunk-JVUZSMYM.js': '3d8b2dec97ff9fe4cabef1c69899b00cb8257c625fb0f66c52f4d9914a6b4232',
    'bridge/lib/bindings.ts': 'a6cbed14b8cfd800d38c714d9538e5b9878edb07933540f97f597ef85c81dd3e',
    'bridge/lib/extension.ts': 'c5fe4cc13f54625e49a2f36b8d3dd6bd3e8f22d8be3a4075acb8e7404ebb4bcc',
  },
};

const here = dirname(fileURLToPath(import.meta.url));
const manifestPath = process.env.PI_UPSTREAM_PATCH_MANIFEST
  ? resolve(process.env.PI_UPSTREAM_PATCH_MANIFEST)
  : resolve(here, '../../vendor/upstream-pi-agent-config/patches/pi-notification-flood/manifest.json');
const upstream = JSON.parse(readFileSync(manifestPath, 'utf8'));
const coreSource = new Map(upstream.files.slice(0, 3).map(file => [file.path, file.edits]));
const rename = value => value
  .replace(/\b[\w-]+\.pi\.task-control\.core\.v1\b/g, 'work-pi.task-control.core.v1')
  .replace(/\b[\w-]+\.pi\.task-control\.v1\b/g, 'work-pi.task-control.v1')
  .replace(/\b[\w-]+\.pi\.task-control\.message\.v1\b/g, 'work-pi.task-control.message.v1')
  .replace(/\b[\w-]+\.pi\.external-input\.v1\b/g, 'work-pi.external-input.v1');
const core = path => coreSource.get(path).map(([find, replace]) => ({find, replace: rename(replace), expected: 1}));

export const EDITS = {
  'pi/dist/core/agent-session.js': core('dist/core/agent-session.js'),
  'pi/node_modules/@earendil-works/pi-agent-core/dist/agent.js': core('node_modules/@earendil-works/pi-agent-core/dist/agent.js'),
  'pi/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js': [
    {find: '/**\n * Agent loop that works with AgentMessage throughout.', replace: 'globalThis[Symbol.for("work-pi.task-control.core.v1")] = { ...globalThis[Symbol.for("work-pi.task-control.core.v1")], loop: true };\n/**\n * Agent loop that works with AgentMessage throughout.', expected: 1},
    ...core('node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js'),
  ],
  'pi/dist/bundle/chunks/chunk-JVUZSMYM.js': [
    {find: 'import{createRequire as createRequire6}from"node:module";', replace: 'import{createRequire as createRequire6}from"node:module";globalThis[Symbol.for("work-pi.task-control.core.v1")]={...globalThis[Symbol.for("work-pi.task-control.core.v1")],session:true,agent:true,loop:true};', expected: 1},
    {find: 'drain(){if(this.mode==="all"){let drained=this.messages.slice();return this.messages=[],drained}let first=this.messages[0];return first?(this.messages=this.messages.slice(1),[first]):[]}', replace: 'drain(){for(;this.messages.length;){let first=this.messages[0],control=first[Symbol.for("work-pi.task-control.message.v1")];if(!control||control.check())break;this.messages=this.messages.slice(1)}if(this.mode==="all"){let drained=this.messages.filter(message=>!message[Symbol.for("work-pi.task-control.message.v1")]||message[Symbol.for("work-pi.task-control.message.v1")].check());return this.messages=[],drained}let first=this.messages[0];return first?(this.messages=this.messages.slice(1),[first]):[]}', expected: 1},
    {find: 'let messages=this.normalizePromptInput(input,images);await this.runPromptMessages(messages)', replace: 'let messages=this.normalizePromptInput(input,images);if(messages.some(message=>message[Symbol.for("work-pi.task-control.message.v1")]&&!message[Symbol.for("work-pi.task-control.message.v1")].check()))return;await this.runPromptMessages(messages)', expected: 1},
    {find: 'async function runAgentLoop(prompts,context,config,emit,signal,streamFn){let newMessages=[...prompts]', replace: 'async function runAgentLoop(prompts,context,config,emit,signal,streamFn){if(prompts.some(message=>message[Symbol.for("work-pi.task-control.message.v1")]&&!message[Symbol.for("work-pi.task-control.message.v1")].check()))return[];let newMessages=[...prompts]', expected: 1},
    {find: 'pendingMessages=await config.getSteeringMessages?.()||[];for(;;)', replace: 'pendingMessages=(await config.getSteeringMessages?.()||[]).filter(message=>!message[Symbol.for("work-pi.task-control.message.v1")]||message[Symbol.for("work-pi.task-control.message.v1")].check());for(;;)', expected: 1},
    {find: '_handleAgentEvent=async event=>{', replace: '_handleAgentEvent=async event=>{globalThis[Symbol.for("work-pi.task-control.v1")]?.observe?.(event,this.sessionId);', expected: 1},
    {find: 'async _runAgentPrompt(messages){this._isAgentRunActive=!0;', replace: 'async _runAgentPrompt(messages){globalThis[Symbol.for("work-pi.task-control.v1")]?.begin?.(this.sessionId);this._isAgentRunActive=!0;', expected: 1},
    {find: 'async prompt(text,options){let expandPromptTemplates=', replace: 'async prompt(text,options){let taskControl=options?.[Symbol.for("work-pi.task-control.message.v1")];let expandPromptTemplates=', expected: 1},
    {find: 'await this._queueFollowUp(expandedText,currentImages):await this._queueSteer(expandedText,currentImages)', replace: 'await this._queueFollowUp(expandedText,currentImages,taskControl):await this._queueSteer(expandedText,currentImages,taskControl)', expected: 1},
    {find: 'messages.push({role:"user",content:userContent,timestamp:Date.now()});for(let msg', replace: 'messages.push({role:"user",content:userContent,timestamp:Date.now()});taskControl&&Object.defineProperty(messages[0],Symbol.for("work-pi.task-control.message.v1"),{value:taskControl});for(let msg', expected: 1},
    {find: 'async _queueSteer(text,images){this._steeringMessages.push(text),this._emitQueueUpdate();let content=[{type:"text",text}];images&&content.push(...images),this.agent.steer({role:"user",content,timestamp:Date.now()})}', replace: 'async _queueSteer(text,images,taskControl){this._steeringMessages.push(text),this._emitQueueUpdate();let content=[{type:"text",text}];images&&content.push(...images);let message={role:"user",content,timestamp:Date.now()};taskControl&&Object.defineProperty(message,Symbol.for("work-pi.task-control.message.v1"),{value:taskControl});this.agent.steer(message)}', expected: 1},
    {find: 'async _queueFollowUp(text,images){this._followUpMessages.push(text),this._emitQueueUpdate();let content=[{type:"text",text}];images&&content.push(...images),this.agent.followUp({role:"user",content,timestamp:Date.now()})}', replace: 'async _queueFollowUp(text,images,taskControl){this._followUpMessages.push(text),this._emitQueueUpdate();let content=[{type:"text",text}];images&&content.push(...images);let message={role:"user",content,timestamp:Date.now()};taskControl&&Object.defineProperty(message,Symbol.for("work-pi.task-control.message.v1"),{value:taskControl});this.agent.followUp(message)}', expected: 1},
    {find: 'async sendCustomMessage(message,options){let appMessage={role:"custom",', replace: 'async sendCustomMessage(message,options){let appMessage={role:"custom",', expected: 1},
    {find: 'options?.deliverAs==="nextTurn"?this._pendingNextTurnMessages.push(appMessage):', replace: 'options?.deliverAs!=="nextTurn"&&Object.defineProperty(appMessage,Symbol.for("work-pi.external-input.v1"),{value:true}),options?.deliverAs==="nextTurn"?this._pendingNextTurnMessages.push(appMessage):', expected: 1},
    {find: 'async sendUserMessage(content,options){let text,images;', replace: 'async sendUserMessage(content,options){let taskControl=globalThis[Symbol.for("work-pi.task-control.v1")]?.take?.(content);let text,images;', expected: 1},
    {find: 'images,source:"extension"})}clearQueue()', replace: 'images,source:"extension",[Symbol.for("work-pi.task-control.message.v1")]:taskControl})}clearQueue()', expected: 1},
  ],
  'bridge/lib/bindings.ts': [
    {find: 'import * as Activity from "./activity.ts";', replace: 'import * as Activity from "./activity.ts";\n(globalThis as any)[Symbol.for("work-pi.task-control.core.v1")] = { ...(globalThis as any)[Symbol.for("work-pi.task-control.core.v1")], bridge: true };', expected: 1},
    {find: '  const messageActivityHooks = messageActivityTypingHooks;\n', replace: '  const messageActivityHooks = messageActivityTypingHooks;\n  const taskPort = () => (globalThis as any)[Symbol.for("work-pi.task-control.v1")];\n  const internal = (ctx: Pi.ExtensionContext) => taskPort()?.internal?.(ctx.sessionManager.getSessionId()) === true;\n', expected: 1},
    {find: '    async onToolExecutionStart(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      agentLifecycleHooks.onToolExecutionStart();', replace: '    async onToolExecutionStart(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      agentLifecycleHooks.onToolExecutionStart();', expected: 1},
    {find: '    onToolExecutionUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      activityRuntime.onToolUpdate({', replace: '    onToolExecutionUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      activityRuntime.onToolUpdate({', expected: 1},
    {find: '    async onToolExecutionEnd(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      activityRuntime.onToolEnd({', replace: '    async onToolExecutionEnd(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      activityRuntime.onToolEnd({', expected: 1},
    {find: '    async onMessageStart(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      await messageActivityHooks.onMessageStart(event, ctx);', replace: '    async onMessageStart(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      if (internal(ctx)) { typing.stop(); previewRuntime.invalidate(); cancelPendingFinalPublication(); return; }\n      await messageActivityHooks.onMessageStart(event, ctx);', expected: 1},
    {find: '    async onMessageUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      if (event.assistantMessageEvent) {', replace: '    async onMessageUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      if (event.assistantMessageEvent) {', expected: 1},
    {find: '    onMessageEnd(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      if (event.message.role === "assistant") {', replace: '    onMessageEnd(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      if (event.message.role === "assistant") {', expected: 1},
    {find: '      activityRuntime.onAgentEnd();\n      await agentLifecycleHooks.onAgentEnd(event, ctx);', replace: '      const internalTurn = internal(ctx);\n      if (!internalTurn) activityRuntime.onAgentEnd();\n      const messages = event.messages.filter(message => !taskPort()?.isInternalMessage?.(message));\n      await agentLifecycleHooks.onAgentEnd({ ...event, messages }, ctx);', expected: 1},
  ],
  'bridge/lib/extension.ts': [
    {find: '  const getQueueItemCount =\n    Queue.createTelegramQueueItemCountGetter(telegramQueueStore);', replace: `  const getQueueItemCount =
    Queue.createTelegramQueueItemCountGetter(telegramQueueStore);
  // work-pi: publish the actual leader/session/route identity used to fence internal work.
  const relayOwnerKey = Symbol.for("work-pi.telegram.relay-owner.v1");
  let relayOwnerContext: Pi.ExtensionContext | undefined;
  const relayOwner = () => {
    const ctx = relayOwnerContext;
    if (!ctx || ctx.mode !== "tui" || !lockRuntime.owns()) return undefined;
    const target = telegramBusLeaderState.getTarget() ??
      (configStore.getAllowedUserId() ? {chatId: configStore.getAllowedUserId()!} : undefined);
    if (!target) return undefined;
    return {pid:process.pid,profile:configStore.getActiveProfileName() ?? "default",
      sessionId:ctx.sessionManager.getSessionId(),leafId:ctx.sessionManager.getLeafId(),target,
      generation:deliveryGenerationSeed,epoch:lockRuntime.getOwnedLeaderEpoch(),
      idle:ctx.isIdle() && !ctx.hasPendingMessages() && !activeTurnRuntime.has() &&
        !lifecycle.hasDispatchPending() && !lifecycle.isCompactionInProgress() && getQueueItemCount() === 0};
  };
  pi.on("session_start", (_event, ctx) => {relayOwnerContext=ctx;(globalThis as any)[relayOwnerKey]=relayOwner;});
  pi.on("session_shutdown", () => {relayOwnerContext=undefined;if((globalThis as any)[relayOwnerKey]===relayOwner) delete (globalThis as any)[relayOwnerKey];});`, expected: 1},
  ],
};

// Filled from an independently applied isolated copy; verify/apply refuse any other bytes.
export const AFTER = {
  'pi/dist/core/agent-session.js': 'aa20e2ce4f4ac4a7d1e80d00a50d803ccc4aa02d8fa7dc7367c811582b7bd737',
  'pi/node_modules/@earendil-works/pi-agent-core/dist/agent.js': 'a8d3db5c2e9d27c76b3a7b41b737d458ad3041023c6f28e956246cfab028e84d',
  'pi/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js': 'e2e4fa1812734b4abc388227eb4419769a003b19f980699b143a30200b0f9ed1',
  'pi/dist/bundle/chunks/chunk-JVUZSMYM.js': '6c8064a02df71cd805b032b5f022c363979b5095d1f65fd3b5406bf962e59811',
  'bridge/lib/bindings.ts': '84a75a94252f038236fd55ab232426a3350343cba55b0794cfe3beea3fe5a29e',
  'bridge/lib/extension.ts': '0c49a35e4c1fea534c48fce15d1bc5636bcbf70c329dd449048cd8fcaa5b8d8a',
};

/**
 * Applies the declared edits of one managed file to `text`, keeping the file's own line endings
 * and refusing when an anchor does not match its expected count. `apply.mjs` (isolated copies)
 * and `install.mjs` (live install / mixed-state recovery) share this one definition, so they can
 * never disagree about what "patched" means.
 */
export function patchText(name, text) {
  const edits = EDITS[name];
  if (!edits) throw Error(`no edits are declared for ${name}`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const norm = value => value.replaceAll('\n', eol);
  let result = text;
  for (const edit of edits) {
    const find = norm(edit.find);
    const count = result.split(find).length - 1;
    if (count !== edit.expected) throw Error(`${name}: anchor matched ${count}, expected ${edit.expected}`);
    result = result.replace(find, norm(edit.replace));
  }
  return result;
}
