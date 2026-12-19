// Windows 适配版运行时控制与外来通道防串台补丁（适用于 Pi 1.4.0 + @llblab/pi-telegram 0.45.0）。
// 沿用 Object-Capability（WeakMap 单次凭据）设计，绝不从文本内容授予控制权或通道归属权。
// 本模块完全自包含，支持从原始 v0 基线或已安装 v1 基线幂等升级到唯一确定的 v2 产物。

const controlMsgKey = 'Symbol.for("work-pi.task-control.message.v1")';
const controlPort = 'globalThis[Symbol.for("work-pi.task-control.v1")]';
const foreignPortKey = 'Symbol.for("work-pi.foreign-channel.v1")';
const foreignMsgKey = 'Symbol.for("work-pi.foreign-channel.message.v1")';
const coreHandshakeKey = 'Symbol.for("work-pi.task-control.core.v1")';
const bridgeSilenceKey = 'Symbol.for("work-pi.task-control.bridges.v1")';

const v1Helpers = `
function __workPiValid(message) { const control = message?.[${controlMsgKey}]; return !control || control.check(); }
function __workPiAttach(message, control, rejected) {
  if (control) Object.defineProperty(message, ${controlMsgKey}, {value: {...control, check() {
    const accepted = control.check(); if (!accepted) rejected?.(); return accepted;
  }}});
  return message;
}
`;

// 外来通道（如飞书）回合生命周期辅助函数：由 sendUserMessage/prompt/_startRun/_emitAgentSettled 共用。
const v2ForeignHelpers = `
function __workPiForeignPort() { return globalThis[${foreignPortKey}]; }
function __workPiFailForeign(sessionId, ticket, error) {
  if (!ticket) return;
  const fp = __workPiForeignPort();
  if (fp?.finish) fp.finish(sessionId, ticket, error);
  else ticket.onFail?.(error);
}
function __workPiSettleForeign(session, runError) {
  const fp = __workPiForeignPort();
  if (fp?.isActive?.(session.sessionId)) {
    if (runError !== undefined) fp.finish?.(session.sessionId, undefined, runError);
    else fp.finish?.(session.sessionId);
  } else if (!session._workPiRunWasInternal && !session._workPiRunWasForeign && fp?.lastSettledChannel?.(session.sessionId) !== "telegram") {
    fp?.markSettled?.(session.sessionId, "local");
  }
  session._workPiRunWasInternal = false;
  session._workPiRunWasForeign = false;
}
`;

const flag = names => `\nglobalThis[${coreHandshakeKey}] = {...globalThis[${coreHandshakeKey}], ${names.map(n => `${n}: true`).join(', ')}};\n`;

function replace(text, from, to, count = 1) {
  const found = text.split(from).length - 1;
  if (found !== count) throw Error(`Anchor count ${found}, expected ${count}: ${from.slice(0, 120)}`);
  return text.replaceAll(from, to);
}

/** 保持目标文件原有换行符（pi-telegram 为 CRLF，Pi core 为 LF），确保 v0 与 v1 升级产物逐字节一致。 */
function replaceEol(text, from, to, count = 1) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const norm = value => value.replaceAll('\n', eol);
  return replace(text, norm(from), norm(to), count);
}

const attachStarting = `const control = trigger[${controlMsgKey}];
        if (control) {
            const retained = this._pendingNextTurnMessages.slice(); let restored = false;
            __workPiAttach(messages[0], control, () => {
                if (!restored) { restored = true; this._pendingNextTurnMessages.unshift(...retained); }
            });
        }
        `;

const queue = (method, field) => {
  return `async ${method}(text, images, taskControl) {
    this.${field}.push(text); this._emitQueueUpdate();
    const content = [{type: "text", text}]; if (images) content.push(...images);
    const message = __workPiAttach({role: "user", content, timestamp: Date.now()}, taskControl, () => {
      const index = this.${field}.indexOf(text); if (index !== -1) this.${field}.splice(index, 1); this._emitQueueUpdate();
    });
    this.agent.${method === '_queueSteer' ? 'steer' : 'followUp'}(message);
  }`;
};

function patchSessionV1(original) {
  let text = original;
  const r = (from, to, count) => { text = replace(text, from, to, count); };
  r('    _handleAgentEvent = async (event) => {', `    _handleAgentEvent = async (event) => {\n        ${controlPort}?.observe?.(event, this.sessionId);`);
  r('    async _startRun(trigger, onStarted) {', `    async _startRun(trigger, onStarted) {\n        ${controlPort}?.begin?.(this.sessionId);`);
  r('        const preflightResult = options?.preflightResult;', `        const preflightResult = options?.preflightResult;\n        const taskControl = options?.[${controlMsgKey}];`);
  r('await this._queueFollowUp(expandedText, currentImages);', 'await this._queueFollowUp(expandedText, currentImages, taskControl);');
  r('await this._queueSteer(expandedText, currentImages);', 'await this._queueSteer(expandedText, currentImages, taskControl);');
  r('{ messageType: "user", prompt: expandedText, images: currentImages }', `{ messageType: "user", prompt: expandedText, images: currentImages, [${controlMsgKey}]: taskControl }`);
  r('        // Inject any pending "nextTurn" messages as context alongside the starting message', `        ${attachStarting}// Inject any pending "nextTurn" messages as context alongside the starting message`);
  for (const [method, field, next] of [['_queueSteer', '_steeringMessages', '    /**'], ['_queueFollowUp', '_followUpMessages', '    /**']]) {
    const start = text.indexOf(`    async ${method}(text, images) {`);
    const end = text.indexOf(next, start + 10);
    if (start < 0 || end < 0) throw Error(`Missing queue ${method}`);
    r(text.slice(start, end), `    ${queue(method, field)}\n`);
  }
  r('    async sendUserMessage(content, options) {', `    async sendUserMessage(content, options) {\n        const taskControl = ${controlPort}?.take?.(content);`);
  r('            source: "extension",\n        });', `            source: "extension",\n            [${controlMsgKey}]: taskControl,\n        });`);
  r('        if (options?.deliverAs === "nextTurn") {', `        if (options?.deliverAs !== "nextTurn") Object.defineProperty(appMessage, Symbol.for("work-pi.external-input.v1"), {value: true});\n        if (options?.deliverAs === "nextTurn") {`);
  return text + v1Helpers + flag(['session']);
}

function patchSessionV2FromV1(v1Text) {
  let text = v1Text;
  const r = (from, to, count) => { text = replace(text, from, to, count); };

  // 1) _emitAgentSettled：等全部 agent_settled 扩展与订阅者完成后，再于 finally 中收口外来通道状态。
  r(
`    async _emitAgentSettled() {
        this._cacheWarmer?.onAgentSettled();
        this._isAgentRunActive = false;
        this._isEmittingAgentSettled = true;
        try {
            const aborted = this._agentRunAbortRequested;
            await this._extensionRunner.emit({ type: "agent_settled", aborted });
            this._emit({ type: "agent_settled", aborted });
        }
        finally {
            this._isEmittingAgentSettled = false;
        }`,
`    async _emitAgentSettled(runError) {
        this._cacheWarmer?.onAgentSettled();
        this._isAgentRunActive = false;
        this._isEmittingAgentSettled = true;
        try {
            const aborted = this._agentRunAbortRequested;
            await this._extensionRunner.emit({ type: "agent_settled", aborted });
            this._emit({ type: "agent_settled", aborted });
        }
        finally {
            this._isEmittingAgentSettled = false;
            __workPiSettleForeign(this, runError);
        }`
  );

  // 2) _handleAgentEvent：若运行中触发内部控制回合，记录标记以避免结算后覆盖前台渠道。
  r(
    `        ${controlPort}?.observe?.(event, this.sessionId);`,
    `        ${controlPort}?.observe?.(event, this.sessionId);\n        if (${controlPort}?.internal?.(this.sessionId)) this._workPiRunWasInternal = true;`
  );

  // 3) _startRun：激活外来通道凭据；_prepareRun 抛错时确定性调用 finish(sid, ticket, err)；
  //    运行期异常保留并传给 _emitAgentSettled(runError)。
  r(
`    async _startRun(trigger, onStarted) {
        ${controlPort}?.begin?.(this.sessionId);
        this._isAgentRunActive = true;
        this._agentRunAbortRequested = false;
        let messages;
        try {
            messages = await this._prepareRun(trigger);
        }
        catch (error) {
            this._isAgentRunActive = false;
            this._flushPendingBashMessages();
            this._flushPendingCustomMessages();
            this._resolveIdleWaitIfIdle();
            throw error;
        }`,
`    async _startRun(trigger, onStarted) {
        ${controlPort}?.begin?.(this.sessionId);
        const foreignTicket = trigger?.[${foreignMsgKey}];
        this._workPiRunWasInternal = Boolean(trigger?.[${controlMsgKey}]);
        this._workPiRunWasForeign = Boolean(foreignTicket);
        this._isAgentRunActive = true;
        this._agentRunAbortRequested = false;
        let messages;
        try {
            if (foreignTicket) {
                const __fp = __workPiForeignPort();
                if (__fp?.active?.(this.sessionId) !== foreignTicket) __fp?.activate?.(this.sessionId, foreignTicket);
            }
            else if (!this._workPiRunWasInternal) __workPiForeignPort()?.markSettled?.(this.sessionId, "local");
            messages = await this._prepareRun(trigger);
        }
        catch (error) {
            this._isAgentRunActive = false;
            this._workPiRunWasInternal = false;
            this._workPiRunWasForeign = false;
            if (foreignTicket) __workPiFailForeign(this.sessionId, foreignTicket, error);
            this._flushPendingBashMessages();
            this._flushPendingCustomMessages();
            this._resolveIdleWaitIfIdle();
            throw error;
        }`
  );

  r(
`        try {
            await this.agent.prompt(messages);
            while (!this._agentRunAbortRequested) {
                if (await this._handlePostAgentRun()) {
                    if (this._agentRunAbortRequested)
                        break;
                    await this.agent.continue();
                    continue;
                }
                if (this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary()))
                    break;
                if (this._agentRunAbortRequested)
                    break;
                await this.agent.continue();
            }
        }
        finally {
            if (this._agentRunAbortRequested)
                this._finishCancelledRetry();
            this._failedResponse = undefined;
            this._runSystemPromptOptions = undefined;
            this._flushPendingBashMessages();
            this._flushPendingCustomMessages();
            await this._emitAgentSettled();
        }`,
`        let __workPiRunError;
        try {
            await this.agent.prompt(messages);
            while (!this._agentRunAbortRequested) {
                if (await this._handlePostAgentRun()) {
                    if (this._agentRunAbortRequested)
                        break;
                    await this.agent.continue();
                    continue;
                }
                if (this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary()))
                    break;
                if (this._agentRunAbortRequested)
                    break;
                await this.agent.continue();
            }
        }
        catch (error) {
            __workPiRunError = error;
            throw error;
        }
        finally {
            if (this._agentRunAbortRequested)
                this._finishCancelledRetry();
            this._failedResponse = undefined;
            this._runSystemPromptOptions = undefined;
            this._flushPendingBashMessages();
            this._flushPendingCustomMessages();
            await this._emitAgentSettled(__workPiRunError);
        }`
  );

  // 4) prompt：覆盖所有早退（extension command / input handled / 流式中禁止 steer/followUp 混入）与抛错路径。
  r(
`        const expandPromptTemplates = options?.expandPromptTemplates ?? true;
        const preflightResult = options?.preflightResult;
        const taskControl = options?.[${controlMsgKey}];`,
`        const expandPromptTemplates = options?.expandPromptTemplates ?? true;
        const preflightResult = options?.preflightResult;
        const taskControl = options?.[${controlMsgKey}];
        const foreignTicket = options?.[${foreignMsgKey}];
        let __workPiForeignHandedOff = false;
        try {`
  );

  r(
`            if (handled) {
                // Extension command executed, no prompt to send
                preflightResult?.("handled");
                return;
            }`,
`            if (handled) {
                // Extension command executed, no prompt to send
                preflightResult?.("handled");
                if (foreignTicket) { __workPiForeignHandedOff = true; __workPiFailForeign(this.sessionId, foreignTicket, new Error("Foreign turn handled by extension command")); }
                return;
            }`
  );

  // 在进入异步 _runInputHandlers 之前先校验流式/重入并激活外来凭据，
  // 从而让 pi-telegram onInput 守卫、queue.ts 就绪检查与 relayOwner().idle 在整个预检窗口均感知活跃外来回合（封死 L9）。
  r(
`        if (this._compactionAbortController !== undefined) {
            throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
        }
        // Emit input event for extension interception (before skill/template expansion)`,
`        if (this._compactionAbortController !== undefined) {
            throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
        }
        if (foreignTicket) {
            if (this.isStreaming) {
                throw new Error(options?.streamingBehavior
                    ? "Foreign channel turn cannot be queued while another run is streaming."
                    : "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
            }
            const __fp = __workPiForeignPort();
            if (__fp?.isActive?.(this.sessionId)) {
                throw new Error("Foreign channel turn is already active for this session.");
            }
            __fp?.activate?.(this.sessionId, foreignTicket);
        }
        // Emit input event for extension interception (before skill/template expansion)`
  );

  r(
`        if (!processedInput) {
            preflightResult?.("handled");
            return;
        }`,
`        if (!processedInput) {
            preflightResult?.("handled");
            if (foreignTicket) { __workPiForeignHandedOff = true; __workPiFailForeign(this.sessionId, foreignTicket, new Error("Foreign turn intercepted by input handler")); }
            return;
        }`
  );

  r(
`        if (this.isStreaming) {
            if (!options?.streamingBehavior) {
                throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
            }`,
`        if (this.isStreaming) {
            if (!options?.streamingBehavior) {
                throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
            }
            if (foreignTicket) {
                throw new Error("Foreign channel turn cannot be queued while another run is streaming.");
            }`
  );

  r(
`        await this._startRun({ messageType: "user", prompt: expandedText, images: currentImages, [${controlMsgKey}]: taskControl }, () => preflightResult?.("started"));
    }`,
`        __workPiForeignHandedOff = true;
        await this._startRun({ messageType: "user", prompt: expandedText, images: currentImages, [${controlMsgKey}]: taskControl, [${foreignMsgKey}]: foreignTicket }, () => preflightResult?.("started"));
        }
        catch (error) {
            if (foreignTicket && !__workPiForeignHandedOff) __workPiFailForeign(this.sessionId, foreignTicket, error);
            throw error;
        }
    }`
  );

  // 5) sendUserMessage：一次性提取 foreignTicket，规范化内容出错时立即失败回执，否则透传至 prompt。
  r(
`    async sendUserMessage(content, options) {
        const taskControl = ${controlPort}?.take?.(content);
        // Normalize content to text string + optional images
        let text;
        let images;
        if (typeof content === "string") {
            text = content;
        }
        else {
            const textParts = [];
            images = [];
            for (const part of content) {
                if (part.type === "text") {
                    textParts.push(part.text);
                }
                else {
                    images.push(part);
                }
            }
            text = textParts.join("\\n");
            if (images.length === 0)
                images = undefined;
        }
        await this.prompt(text, {
            expandPromptTemplates: options?.expandPromptTemplates ?? false,
            streamingBehavior: options?.deliverAs,
            images,
            source: "extension",
            [${controlMsgKey}]: taskControl,
        });
    }`,
`    async sendUserMessage(content, options) {
        const taskControl = ${controlPort}?.take?.(content);
        const foreignTicket = __workPiForeignPort()?.take?.(content);
        // Normalize content to text string + optional images
        let text;
        let images;
        try {
            if (typeof content === "string") {
                text = content;
            }
            else {
                const textParts = [];
                images = [];
                for (const part of content) {
                    if (part.type === "text") {
                        textParts.push(part.text);
                    }
                    else {
                        images.push(part);
                    }
                }
                text = textParts.join("\\n");
                if (images.length === 0)
                    images = undefined;
            }
        }
        catch (error) {
            __workPiFailForeign(this.sessionId, foreignTicket, error);
            throw error;
        }
        await this.prompt(text, {
            expandPromptTemplates: options?.expandPromptTemplates ?? false,
            streamingBehavior: options?.deliverAs,
            images,
            source: "extension",
            [${controlMsgKey}]: taskControl,
            [${foreignMsgKey}]: foreignTicket,
        });
    }`
  );

  return text + v2ForeignHelpers;
}

function patchBundleV1(original) {
  let text = original;
  const r = (from, to, count) => { text = replace(text, from, to, count); };
  r('drain(){let drained=this.peek();', 'drain(){this.messages=this.messages.filter(__workPiValid);let drained=this.peek();');
  r('await this.runPromptMessages(messages)}async continue()', 'if(messages.some(message=>!__workPiValid(message)))return;await this.runPromptMessages(messages)}async continue()');
  r('async function runAgentLoop(prompts,context,config,emit,signal,streamFn){', 'async function runAgentLoop(prompts,context,config,emit,signal,streamFn){if(prompts.some(message=>!__workPiValid(message)))return[];');
  r('await config.getSteeringMessages?.()||[]', '(await config.getSteeringMessages?.()||[]).filter(__workPiValid)', 3);
  r('await config.getFollowUpMessages?.()||[]', '(await config.getFollowUpMessages?.()||[]).filter(__workPiValid)');
  r('_handleAgentEvent=async event=>{', `_handleAgentEvent=async event=>{${controlPort}?.observe?.(event,this.sessionId);`);
  r('async _startRun(trigger,onStarted){', `async _startRun(trigger,onStarted){${controlPort}?.begin?.(this.sessionId);`);
  r('preflightResult=options?.preflightResult;', `preflightResult=options?.preflightResult,taskControl=options?.[${controlMsgKey}];`);
  r('await this._queueFollowUp(expandedText,currentImages)', 'await this._queueFollowUp(expandedText,currentImages,taskControl)');
  r('await this._queueSteer(expandedText,currentImages)', 'await this._queueSteer(expandedText,currentImages,taskControl)');
  r('{messageType:"user",prompt:expandedText,images:currentImages}', `{messageType:"user",prompt:expandedText,images:currentImages,[${controlMsgKey}]:taskControl}`);
  r('messages.push(...this._pendingNextTurnMessages)', `${attachStarting}messages.push(...this._pendingNextTurnMessages)`);
  for (const [method, field, next] of [['_queueSteer', '_steeringMessages', 'async _queueFollowUp'], ['_queueFollowUp', '_followUpMessages', '_throwIfExtensionCommand']]) {
    const start = text.indexOf(`async ${method}(text,images){`);
    const end = text.indexOf(next, start + 10);
    if (start < 0 || end < 0) throw Error(`Missing bundle queue ${method}`);
    r(text.slice(start, end), queue(method, field));
  }
  r('async sendUserMessage(content,options){', `async sendUserMessage(content,options){const taskControl=${controlPort}?.take?.(content);`);
  r('source:"extension"})}clearQueue()', `source:"extension",[${controlMsgKey}]:taskControl})}clearQueue()`);
  r('if(options?.deliverAs==="nextTurn")this._pendingNextTurnMessages.push(appMessage);', 'if(options?.deliverAs!=="nextTurn")Object.defineProperty(appMessage,Symbol.for("work-pi.external-input.v1"),{value:true});if(options?.deliverAs==="nextTurn")this._pendingNextTurnMessages.push(appMessage);');
  return text + v1Helpers + flag(['session', 'agent', 'loop']);
}

function patchBundleV2FromV1(v1Text) {
  let text = v1Text;
  const r = (from, to, count) => { text = replace(text, from, to, count); };

  // 1) _emitAgentSettled
  r(
    'async _emitAgentSettled(){this._cacheWarmer?.onAgentSettled(),this._isAgentRunActive=!1,this._isEmittingAgentSettled=!0;try{let aborted=this._agentRunAbortRequested;await this._extensionRunner.emit({type:"agent_settled",aborted}),this._emit({type:"agent_settled",aborted})}finally{this._isEmittingAgentSettled=!1}',
    'async _emitAgentSettled(runError){this._cacheWarmer?.onAgentSettled(),this._isAgentRunActive=!1,this._isEmittingAgentSettled=!0;try{let aborted=this._agentRunAbortRequested;await this._extensionRunner.emit({type:"agent_settled",aborted}),this._emit({type:"agent_settled",aborted})}finally{this._isEmittingAgentSettled=!1,__workPiSettleForeign(this,runError)}'
  );

  // 2) _handleAgentEvent
  r(
    `_handleAgentEvent=async event=>{${controlPort}?.observe?.(event,this.sessionId);`,
    `_handleAgentEvent=async event=>{${controlPort}?.observe?.(event,this.sessionId);if(${controlPort}?.internal?.(this.sessionId))this._workPiRunWasInternal=!0;`
  );

  // 3) _startRun
  r(
    `async _startRun(trigger,onStarted){${controlPort}?.begin?.(this.sessionId);this._isAgentRunActive=!0,this._agentRunAbortRequested=!1;let messages;try{messages=await this._prepareRun(trigger)}catch(error){throw this._isAgentRunActive=!1,this._flushPendingBashMessages(),this._flushPendingCustomMessages(),this._resolveIdleWaitIfIdle(),error}`,
    `async _startRun(trigger,onStarted){${controlPort}?.begin?.(this.sessionId);const foreignTicket=trigger?.[${foreignMsgKey}];this._workPiRunWasInternal=Boolean(trigger?.[${controlMsgKey}]),this._workPiRunWasForeign=Boolean(foreignTicket),this._isAgentRunActive=!0,this._agentRunAbortRequested=!1;let messages;try{if(foreignTicket){const __fp=__workPiForeignPort();__fp?.active?.(this.sessionId)!==foreignTicket&&__fp?.activate?.(this.sessionId,foreignTicket)}else if(!this._workPiRunWasInternal)__workPiForeignPort()?.markSettled?.(this.sessionId,"local");messages=await this._prepareRun(trigger)}catch(error){throw this._isAgentRunActive=!1,this._workPiRunWasInternal=!1,this._workPiRunWasForeign=!1,foreignTicket&&__workPiFailForeign(this.sessionId,foreignTicket,error),this._flushPendingBashMessages(),this._flushPendingCustomMessages(),this._resolveIdleWaitIfIdle(),error}`
  );

  r(
    'try{for(await this.agent.prompt(messages);!this._agentRunAbortRequested;){if(await this._handlePostAgentRun()){if(this._agentRunAbortRequested)break;await this.agent.continue();continue}if(this._agentRunAbortRequested||!await this._runBeforeSettleBoundary()||this._agentRunAbortRequested)break;await this.agent.continue()}}finally{this._agentRunAbortRequested&&this._finishCancelledRetry(),this._failedResponse=void 0,this._runSystemPromptOptions=void 0,this._flushPendingBashMessages(),this._flushPendingCustomMessages(),await this._emitAgentSettled()}',
    'let __workPiRunError;try{for(await this.agent.prompt(messages);!this._agentRunAbortRequested;){if(await this._handlePostAgentRun()){if(this._agentRunAbortRequested)break;await this.agent.continue();continue}if(this._agentRunAbortRequested||!await this._runBeforeSettleBoundary()||this._agentRunAbortRequested)break;await this.agent.continue()}}catch(error){throw __workPiRunError=error,error}finally{this._agentRunAbortRequested&&this._finishCancelledRetry(),this._failedResponse=void 0,this._runSystemPromptOptions=void 0,this._flushPendingBashMessages(),this._flushPendingCustomMessages(),await this._emitAgentSettled(__workPiRunError)}'
  );

  // 4) prompt
  r(
    `let expandPromptTemplates=options?.expandPromptTemplates??!0,preflightResult=options?.preflightResult,taskControl=options?.[${controlMsgKey}];if(expandPromptTemplates&&text.startsWith("/")&&await this._tryExecuteExtensionCommand(text)){preflightResult?.("handled");return}if(this._compactionAbortController!==void 0)throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");let processedInput=await this._runInputHandlers(text,options?.images,options?.source??"interactive",this.isStreaming?options?.streamingBehavior:void 0);if(!processedInput){preflightResult?.("handled");return}let{text:currentText,images:currentImages}=processedInput,expandedText=currentText;if(expandPromptTemplates&&(expandedText=this._expandSkillCommand(expandedText),expandedText=expandPromptTemplate(expandedText,[...this.promptTemplates])),this.isStreaming){if(!options?.streamingBehavior)throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");options.streamingBehavior==="followUp"?await this._queueFollowUp(expandedText,currentImages,taskControl):await this._queueSteer(expandedText,currentImages,taskControl),preflightResult?.("queued");return}if(!this.model)throw new Error(formatNoModelSelectedMessage());if(!(this._modelRuntime.hasConfiguredAuth(this.model.provider)||await this._modelRuntime.checkAuth(this.model.provider)!==void 0))throw this._modelRuntime.isUsingOAuth(this.model.provider)?new Error(\`Authentication failed for "\${this.model.provider}". Credentials may have expired or network is unavailable. Run '/login \${this.model.provider}' to re-authenticate.\`):new Error(formatNoApiKeyFoundMessage(this.model.provider));await this._startRun({messageType:"user",prompt:expandedText,images:currentImages,[${controlMsgKey}]:taskControl},()=>preflightResult?.("started"))}`,
    `let expandPromptTemplates=options?.expandPromptTemplates??!0,preflightResult=options?.preflightResult,taskControl=options?.[${controlMsgKey}],foreignTicket=options?.[${foreignMsgKey}],__workPiForeignHandedOff=!1;try{if(expandPromptTemplates&&text.startsWith("/")&&await this._tryExecuteExtensionCommand(text)){preflightResult?.("handled"),foreignTicket&&(__workPiForeignHandedOff=!0,__workPiFailForeign(this.sessionId,foreignTicket,new Error("Foreign turn handled by extension command")));return}if(this._compactionAbortController!==void 0)throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");if(foreignTicket){if(this.isStreaming)throw new Error(options?.streamingBehavior?"Foreign channel turn cannot be queued while another run is streaming.":"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");const __fp=__workPiForeignPort();if(__fp?.isActive?.(this.sessionId))throw new Error("Foreign channel turn is already active for this session.");__fp?.activate?.(this.sessionId,foreignTicket)}let processedInput=await this._runInputHandlers(text,options?.images,options?.source??"interactive",this.isStreaming?options?.streamingBehavior:void 0);if(!processedInput){preflightResult?.("handled"),foreignTicket&&(__workPiForeignHandedOff=!0,__workPiFailForeign(this.sessionId,foreignTicket,new Error("Foreign turn intercepted by input handler")));return}let{text:currentText,images:currentImages}=processedInput,expandedText=currentText;if(expandPromptTemplates&&(expandedText=this._expandSkillCommand(expandedText),expandedText=expandPromptTemplate(expandedText,[...this.promptTemplates])),this.isStreaming){if(!options?.streamingBehavior)throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");if(foreignTicket)throw new Error("Foreign channel turn cannot be queued while another run is streaming.");options.streamingBehavior==="followUp"?await this._queueFollowUp(expandedText,currentImages,taskControl):await this._queueSteer(expandedText,currentImages,taskControl),preflightResult?.("queued");return}if(!this.model)throw new Error(formatNoModelSelectedMessage());if(!(this._modelRuntime.hasConfiguredAuth(this.model.provider)||await this._modelRuntime.checkAuth(this.model.provider)!==void 0))throw this._modelRuntime.isUsingOAuth(this.model.provider)?new Error(\`Authentication failed for "\${this.model.provider}". Credentials may have expired or network is unavailable. Run '/login \${this.model.provider}' to re-authenticate.\`):new Error(formatNoApiKeyFoundMessage(this.model.provider));__workPiForeignHandedOff=!0,await this._startRun({messageType:"user",prompt:expandedText,images:currentImages,[${controlMsgKey}]:taskControl,[${foreignMsgKey}]:foreignTicket},()=>preflightResult?.("started"))}catch(error){throw foreignTicket&&!__workPiForeignHandedOff&&__workPiFailForeign(this.sessionId,foreignTicket,error),error}}`
  );

  // 5) sendUserMessage
  r(
    `async sendUserMessage(content,options){const taskControl=${controlPort}?.take?.(content);let text,images;if(typeof content=="string")text=content;else{let textParts=[];images=[];for(let part of content)part.type==="text"?textParts.push(part.text):images.push(part);text=textParts.join(\`\n\`),images.length===0&&(images=void 0)}await this.prompt(text,{expandPromptTemplates:options?.expandPromptTemplates??!1,streamingBehavior:options?.deliverAs,images,source:"extension",[${controlMsgKey}]:taskControl})}clearQueue()`,
    `async sendUserMessage(content,options){const taskControl=${controlPort}?.take?.(content),foreignTicket=__workPiForeignPort()?.take?.(content);let text,images;try{if(typeof content=="string")text=content;else{let textParts=[];images=[];for(let part of content)part.type==="text"?textParts.push(part.text):images.push(part);text=textParts.join(\`\n\`),images.length===0&&(images=void 0)}}catch(error){throw __workPiFailForeign(this.sessionId,foreignTicket,error),error}await this.prompt(text,{expandPromptTemplates:options?.expandPromptTemplates??!1,streamingBehavior:options?.deliverAs,images,source:"extension",[${controlMsgKey}]:taskControl,[${foreignMsgKey}]:foreignTicket})}clearQueue()`
  );

  return text + v2ForeignHelpers;
}

function patchBridgeBindingsV1(original) {
  let text = original;
  const r = (from, to, count) => { text = replaceEol(text, from, to, count); };
  r('import * as Activity from "./activity.ts";', `import * as Activity from "./activity.ts";\n(globalThis as any)[${coreHandshakeKey}] = { ...(globalThis as any)[${coreHandshakeKey}], bridge: true };`);
  r('  const messageActivityHooks = messageActivityTypingHooks;\n', '  const messageActivityHooks = messageActivityTypingHooks;\n  const taskPort = () => (globalThis as any)[Symbol.for("work-pi.task-control.v1")];\n  const internal = (ctx: Pi.ExtensionContext) => taskPort()?.internal?.(ctx.sessionManager.getSessionId()) === true;\n');
  r('    async onToolExecutionStart(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      agentLifecycleHooks.onToolExecutionStart();', '    async onToolExecutionStart(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      agentLifecycleHooks.onToolExecutionStart();');
  r('    onToolExecutionUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      activityRuntime.onToolUpdate({', '    onToolExecutionUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      activityRuntime.onToolUpdate({');
  r('    async onToolExecutionEnd(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      activityRuntime.onToolEnd({', '    async onToolExecutionEnd(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      activityRuntime.onToolEnd({');
  r('    async onMessageStart(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      await messageActivityHooks.onMessageStart(event, ctx);', '    async onMessageStart(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      if (internal(ctx)) { typing.stop(); previewRuntime.invalidate(); cancelPendingFinalPublication(); return; }\n      await messageActivityHooks.onMessageStart(event, ctx);');
  r('    async onMessageUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      if (event.assistantMessageEvent) {', '    async onMessageUpdate(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      if (event.assistantMessageEvent) {');
  r('    onMessageEnd(event, ctx) {\n      if (!isSessionContextActive(ctx)) return;\n      if (event.message.role === "assistant") {', '    onMessageEnd(event, ctx) {\n      if (!isSessionContextActive(ctx) || internal(ctx)) return;\n      if (event.message.role === "assistant") {');
  r('      activityRuntime.onAgentEnd();\n      await agentLifecycleHooks.onAgentEnd(event, ctx);', '      const internalTurn = internal(ctx);\n      if (!internalTurn) activityRuntime.onAgentEnd();\n      const messages = event.messages.filter(message => !taskPort()?.isInternalMessage?.(message));\n      await agentLifecycleHooks.onAgentEnd({ ...event, messages }, ctx);');
  return text;
}

function patchBridgeBindingsV2FromV1(v1Text) {
  let text = v1Text;
  const r = (from, to, count) => { text = replaceEol(text, from, to, count); };

  // 1) 在 typing 与 compactionObserver 之前声明外来通道检测器，覆盖回合内与回合后 context-budget 压缩。
  r(
`  let uiPromptActive = false;
  const startAgentActivityTypingLoop = (ctx: Pi.ExtensionContext): boolean => {
    if (uiPromptActive || !canSendAgentActivity(ctx)) return false;`,
`  const foreignPort = () => (globalThis as any)[${foreignPortKey}];
  const foreign = (ctx: Pi.ExtensionContext) => foreignPort()?.isActive?.(ctx.sessionManager.getSessionId()) === true;
  const suppressCompactionForForeign = (ctx: Pi.ExtensionContext) =>
    foreign(ctx) || (!activeTurnRuntime.has() && foreignPort()?.lastSettledChannel?.(ctx.sessionManager.getSessionId()) === "feishu");
  let uiPromptActive = false;
  const startAgentActivityTypingLoop = (ctx: Pi.ExtensionContext): boolean => {
    if (uiPromptActive || !canSendAgentActivity(ctx) || silenced(ctx)) return false;`
  );

  // 2) compactionObserver 保持 setCompactionInProgress 状态同步，但外来通道回合及刚结束飞书回合后禁止 typing。
  r(
    '    startTypingLoop: startAgentActivityTypingLoop,',
    '    startTypingLoop: (ctx) => suppressCompactionForForeign(ctx) ? false : startAgentActivityTypingLoop(ctx),'
  );

  // 3) 定义 silenced(ctx) = internal(ctx) || foreign(ctx)
  r(
    '  const internal = (ctx: Pi.ExtensionContext) => taskPort()?.internal?.(ctx.sessionManager.getSessionId()) === true;\n',
    '  const internal = (ctx: Pi.ExtensionContext) => taskPort()?.internal?.(ctx.sessionManager.getSessionId()) === true;\n  const silenced = (ctx: Pi.ExtensionContext) => internal(ctx) || foreign(ctx);\n'
  );

  // 4) onInput：外来回合不污染 pendingInputSource
  r(
`    onInput(event) {
      activityRuntime.recordInputSource(event.source ?? "unknown");
    },`,
`    onInput(event, ctx) {
      if (foreign(ctx)) return;
      activityRuntime.recordInputSource(event.source ?? "unknown");
    },`
  );

  // 5) onSessionBeforeCompact / onSessionCompact / onSessionCompactFailed：
  //    保持 lifecycle.setCompactionInProgress(true/false) 同步，外来或刚结算飞书回合禁止发压缩通知与活动事件。
  r(
`    async onSessionBeforeCompact(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const shouldNotify = !(lifecycle.isCompactionInProgress?.() ?? false);
      if (shouldNotify) observedAutomaticCompaction = true;
      activityRuntime.onCompactionStart(Pi.getSessionCompactionReason(event));
      compactionObserver.onSessionBeforeCompact(event, ctx);
      if (shouldNotify) sendCompactionNotice(Commands.TELEGRAM_COMPACTION_STARTED_MARKDOWN, ctx);
    },
    async onSessionCompact(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      activityRuntime.onCompactionEnd(Pi.getSessionCompactionReason(event));
      compactionObserver.onSessionCompact(event, ctx);
      if (observedAutomaticCompaction) {
        observedAutomaticCompaction = false;
        sendCompactionNotice(Commands.TELEGRAM_COMPACTION_COMPLETED_MARKDOWN, ctx);
      }
    },
    async onSessionCompactFailed(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const shouldNotify = observedAutomaticCompaction;
      compactionObserver.onSessionCompactFailed(event, ctx);
      if (!shouldNotify) return;
      const notice = event.aborted
        ? "**⚠️ Compaction cancelled.**"
        : "**⚠️ Compaction failed.**";
      sendCompactionNotice(notice, ctx);
    },`,
`    async onSessionBeforeCompact(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const suppressNotice = suppressCompactionForForeign(ctx);
      const shouldNotify = !suppressNotice && !(lifecycle.isCompactionInProgress?.() ?? false);
      if (shouldNotify) observedAutomaticCompaction = true;
      if (!suppressNotice) activityRuntime.onCompactionStart(Pi.getSessionCompactionReason(event));
      compactionObserver.onSessionBeforeCompact(event, ctx);
      if (shouldNotify) sendCompactionNotice(Commands.TELEGRAM_COMPACTION_STARTED_MARKDOWN, ctx);
    },
    async onSessionCompact(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const suppressNotice = suppressCompactionForForeign(ctx);
      if (!suppressNotice) activityRuntime.onCompactionEnd(Pi.getSessionCompactionReason(event));
      compactionObserver.onSessionCompact(event, ctx);
      if (observedAutomaticCompaction) {
        observedAutomaticCompaction = false;
        if (!suppressNotice) sendCompactionNotice(Commands.TELEGRAM_COMPACTION_COMPLETED_MARKDOWN, ctx);
      }
    },
    async onSessionCompactFailed(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const suppressNotice = suppressCompactionForForeign(ctx);
      const shouldNotify = observedAutomaticCompaction && !suppressNotice;
      compactionObserver.onSessionCompactFailed(event, ctx);
      if (!shouldNotify) return;
      const notice = event.aborted
        ? "**⚠️ Compaction cancelled.**"
        : "**⚠️ Compaction failed.**";
      sendCompactionNotice(notice, ctx);
    },`
  );

  // 6) onAgentStart：外来回合直接跳过，避免启动 Telegram typing、绑定队列 activeTurn 或覆盖 /stop abort handler。
  r(
`    async onAgentStart(event, ctx) {
      if (!isSessionContextActive(ctx)) return;`,
`    async onAgentStart(event, ctx) {
      if (!isSessionContextActive(ctx) || foreign(ctx)) return;`
  );

  // 7) onToolExecutionStart/Update/End 与 onMessageStart/Update/End：将 internal(ctx) 扩为 silenced(ctx)。
  r(
`    async onToolExecutionStart(event, ctx) {
      if (!isSessionContextActive(ctx) || internal(ctx)) return;`,
`    async onToolExecutionStart(event, ctx) {
      if (!isSessionContextActive(ctx) || silenced(ctx)) return;`
  );
  r(
`    onToolExecutionUpdate(event, ctx) {
      if (!isSessionContextActive(ctx) || internal(ctx)) return;`,
`    onToolExecutionUpdate(event, ctx) {
      if (!isSessionContextActive(ctx) || silenced(ctx)) return;`
  );
  r(
`    async onToolExecutionEnd(event, ctx) {
      if (!isSessionContextActive(ctx) || internal(ctx)) return;`,
`    async onToolExecutionEnd(event, ctx) {
      if (!isSessionContextActive(ctx) || silenced(ctx)) return;`
  );
  r(
    '      if (internal(ctx)) { typing.stop(); previewRuntime.invalidate(); cancelPendingFinalPublication(); return; }',
    '      if (silenced(ctx)) { typing.stop(); previewRuntime.invalidate(); cancelPendingFinalPublication(); return; }'
  );
  r(
`    async onMessageUpdate(event, ctx) {
      if (!isSessionContextActive(ctx) || internal(ctx)) return;`,
`    async onMessageUpdate(event, ctx) {
      if (!isSessionContextActive(ctx) || silenced(ctx)) return;`
  );
  r(
`    onMessageEnd(event, ctx) {
      if (!isSessionContextActive(ctx) || internal(ctx)) return;`,
`    onMessageEnd(event, ctx) {
      if (!isSessionContextActive(ctx) || silenced(ctx)) return;`
  );

  // 8) onUiPromptStart / onUiPromptEnd
  r(
`    onUiPromptStart(event, ctx) {
      if (!isSessionContextActive(ctx)) return;`,
`    onUiPromptStart(event, ctx) {
      if (!isSessionContextActive(ctx) || foreign(ctx)) return;`
  );
  r(
`    onUiPromptEnd(_event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      uiPromptActive = false;
      activityRuntime.onUiPromptEnd();
      if (agentWorkActive || lifecycle.isCompactionInProgress()) {
        startAgentActivityTypingLoop(ctx);
      }`,
`    onUiPromptEnd(_event, ctx) {
      if (!isSessionContextActive(ctx) || foreign(ctx)) return;
      uiPromptActive = false;
      activityRuntime.onUiPromptEnd();
      if (agentWorkActive || (lifecycle.isCompactionInProgress() && !suppressCompactionForForeign(ctx))) {
        startAgentActivityTypingLoop(ctx);
      }`
  );

  // 9) onAgentEnd / onAgentSettled：外来回合跳过投影与生命周期，但在 onAgentSettled 触发延迟队列派发防止饿死。
  r(
`    async onAgentEnd(event, ctx) {
      if (!isSessionContextActive(ctx)) return;`,
`    async onAgentEnd(event, ctx) {
      if (!isSessionContextActive(ctx) || foreign(ctx)) return;`
  );
  r(
`    async onAgentSettled(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const pending = pendingFinalPublication;
      try {
        await agentLifecycleHooks.onAgentSettled(event, ctx);
      } finally {
        if (pendingFinalPublication === pending) cancelPendingFinalPublication();
      }
      if (!isSessionContextActive(ctx)) return;
      agentWorkActive = false;`,
`    async onAgentSettled(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      if (foreign(ctx)) {
        deferredQueueDispatchRuntime.request(dispatchNextQueuedTelegramTurn);
        return;
      }
      const hadTelegramTurn = activeTurnRuntime.has();
      const pending = pendingFinalPublication;
      try {
        await agentLifecycleHooks.onAgentSettled(event, ctx);
      } finally {
        if (pendingFinalPublication === pending) cancelPendingFinalPublication();
      }
      if (!isSessionContextActive(ctx)) return;
      if (hadTelegramTurn) foreignPort()?.markSettled?.(ctx.sessionManager.getSessionId(), "telegram");
      agentWorkActive = false;`
  );

  // 10) onBeforeAgentStart：外来回合不注入 Telegram 系统提示后缀。
  r(
`    onBeforeAgentStart: Prompts.createTelegramProactiveBeforeAgentStartHook({
      reconcileAvailability: modelContextAvailabilityRuntime.reconcile,
      isAvailable: canSendAgentActivity,
    }),`,
`    onBeforeAgentStart: (() => {
      const baseOnBeforeAgentStart = Prompts.createTelegramProactiveBeforeAgentStartHook({
        reconcileAvailability: modelContextAvailabilityRuntime.reconcile,
        isAvailable: canSendAgentActivity,
      });
      return async (event, ctx) => {
        if (foreign(ctx)) return;
        return baseOnBeforeAgentStart(event, ctx);
      };
    })(),`
  );

  return text;
}

function patchBridgeExtensionV1(original) {
  return replaceEol(
    original,
    '  const getQueueItemCount =\n    Queue.createTelegramQueueItemCountGetter(telegramQueueStore);',
    `  const getQueueItemCount =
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
  pi.on("session_shutdown", () => {relayOwnerContext=undefined;if((globalThis as any)[relayOwnerKey]===relayOwner) delete (globalThis as any)[relayOwnerKey];});`
  );
}

function patchBridgeExtensionV2FromV1(v1Text) {
  return replaceEol(
    v1Text,
    `  // work-pi: publish the actual leader/session/route identity used to fence internal work.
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
  };`,
    `  // work-pi: 声明 Telegram 桥接已加载且具备静默隔离能力，供多渠道 Relay 门禁核验。
  (globalThis as any)[${bridgeSilenceKey}] = {
    ...(globalThis as any)[${bridgeSilenceKey}],
    telegram: { loaded: true, silent: true },
  };
  // work-pi: publish the actual leader/session/route identity used to fence internal work.
  const relayOwnerKey = Symbol.for("work-pi.telegram.relay-owner.v1");
  let relayOwnerContext: Pi.ExtensionContext | undefined;
  const relayOwner = () => {
    const ctx = relayOwnerContext;
    if (!ctx || ctx.mode !== "tui" || !lockRuntime.owns()) return undefined;
    const target = telegramBusLeaderState.getTarget() ??
      (configStore.getAllowedUserId() ? {chatId: configStore.getAllowedUserId()!} : undefined);
    if (!target) return undefined;
    const foreignPort = (globalThis as any)[${foreignPortKey}];
    return {pid:process.pid,profile:configStore.getActiveProfileName() ?? "default",
      sessionId:ctx.sessionManager.getSessionId(),leafId:ctx.sessionManager.getLeafId(),target,
      generation:deliveryGenerationSeed,epoch:lockRuntime.getOwnedLeaderEpoch(),
      idle:ctx.isIdle() && !ctx.hasPendingMessages() && !activeTurnRuntime.has() &&
        !lifecycle.hasDispatchPending() && !lifecycle.isCompactionInProgress() && getQueueItemCount() === 0 &&
        !foreignPort?.isActive?.(ctx.sessionManager.getSessionId())};
  };`
  );
}

function patchBridgeQueue(original) {
  return replaceEol(
    original,
    `export function createTelegramDispatchReadinessChecker<TContext>(
  deps: TelegramDispatchReadinessDeps<TContext>,
): (ctx: TContext) => boolean {
  return (ctx) =>
    canDispatchTelegramTurnState({
      compactionInProgress: deps.isCompactionInProgress(),
      hasActiveTelegramTurn: deps.hasActiveTurn(),
      hasPendingTelegramDispatch: deps.hasDispatchPending(),
      isIdle: deps.isIdle(ctx),
      hasPendingMessages: deps.hasPendingMessages(ctx),
    });
}`,
    `export function createTelegramDispatchReadinessChecker<TContext>(
  deps: TelegramDispatchReadinessDeps<TContext>,
): (ctx: TContext) => boolean {
  return (ctx) => {
    // 外来通道回合活跃期间禁止 Telegram 队列看门狗抢跑派发（防 L9 预检窗口竞态）。
    const foreignPort = (globalThis as any)[${foreignPortKey}];
    const sid = (ctx as any)?.sessionManager?.getSessionId?.();
    if (foreignPort?.isActive?.(sid) === true) return false;
    return canDispatchTelegramTurnState({
      compactionInProgress: deps.isCompactionInProgress(),
      hasActiveTelegramTurn: deps.hasActiveTurn(),
      hasPendingTelegramDispatch: deps.hasDispatchPending(),
      isIdle: deps.isIdle(ctx),
      hasPendingMessages: deps.hasPendingMessages(ctx),
    });
  };
}`
  );
}

function patchBridgePrompts(original) {
  return replaceEol(
    original,
    '  const trimmedPrompt = options.prompt.trimStart();',
    '  const trimmedPrompt = (options.prompt ?? "").trimStart();'
  );
}

export function patchText(kind, original) {
  if (kind === 'bridgeEntry') {
    return replace(original, 'export { default } from "./lib/extension.ts";', `import telegramExtension from "./lib/extension.ts";

export default function workerAwareTelegram(...args: Parameters<typeof telegramExtension>) {
  // 有限 Worker 不连接 Telegram，也不注册桥接后台服务；其余实例沿用上游入口。
  if (process.env.PI_AGENT_WORKSPACE_ROLE === "worker") return;
  return telegramExtension(...args);
}`);
  }
  if (kind === 'bridgeBindings') {
    const v1 = original.includes('Symbol.for("work-pi.task-control.core.v1")') ? original : patchBridgeBindingsV1(original);
    return patchBridgeBindingsV2FromV1(v1);
  }
  if (kind === 'bridgeExtension') {
    const v1 = original.includes('Symbol.for("work-pi.telegram.relay-owner.v1")') ? original : patchBridgeExtensionV1(original);
    return patchBridgeExtensionV2FromV1(v1);
  }
  if (kind === 'bridgeQueue') {
    return patchBridgeQueue(original);
  }
  if (kind === 'bridgePrompts') {
    return patchBridgePrompts(original);
  }
  if (kind === 'session') {
    const v1 = original.includes('Symbol.for("work-pi.task-control.core.v1")') ? original : patchSessionV1(original);
    return patchSessionV2FromV1(v1);
  }
  if (kind === 'bundle') {
    const v1 = original.includes('Symbol.for("work-pi.task-control.core.v1")') ? original : patchBundleV1(original);
    return patchBundleV2FromV1(v1);
  }
  let text = original;
  const r = (from, to, count) => { text = replace(text, from, to, count); };
  if (kind === 'agent') {
    r('    drain() {\n        const drained = this.peek();', '    drain() {\n        this.messages = this.messages.filter(__workPiValid);\n        const drained = this.peek();');
    r('        await this.runPromptMessages(messages);', '        if (messages.some(message => !__workPiValid(message))) return;\n        await this.runPromptMessages(messages);');
  } else if (kind === 'loop') {
    r('export async function runAgentLoop(prompts, context, config, emit, signal, streamFn) {', 'export async function runAgentLoop(prompts, context, config, emit, signal, streamFn) {\n    if (prompts.some(message => !__workPiValid(message))) return [];');
    r('(await config.getSteeringMessages?.()) || []', '((await config.getSteeringMessages?.()) || []).filter(__workPiValid)', 3);
    r('(await config.getFollowUpMessages?.()) || []', '((await config.getFollowUpMessages?.()) || []).filter(__workPiValid)');
  } else {
    throw Error(`Unknown patch kind ${kind}`);
  }
  return text + v1Helpers + flag([kind]);
}
