import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  COORDINATION_CONTEXT_TYPE,
  COORDINATION_POLICY_MARKER,
  PRODUCTION_COORDINATION_CAPABILITIES,
  VERIFICATION_COORDINATION_CAPABILITIES,
  buildCoordinationPolicy,
  registerCoordinationPolicy,
  withCoordinationPolicy,
} from "../src/coordination-policy.ts";

/** Captures the before_agent_start handler so the injection can be exercised without Pi. */
function fakePi() {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const pi = {
    on(event: string, handler: (event: unknown) => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

test("the policy is appended exactly once, however often it runs", () => {
  const base = "You are a coding assistant.";
  const once = withCoordinationPolicy(base, PRODUCTION_COORDINATION_CAPABILITIES);
  assert.notEqual(once, base);
  assert.ok(once.includes(COORDINATION_POLICY_MARKER));
  // A second turn (and a reload) must not stack a second copy.
  assert.equal(withCoordinationPolicy(once, PRODUCTION_COORDINATION_CAPABILITIES), once);
  assert.equal(once.split(COORDINATION_POLICY_MARKER).length - 1, 1);
});

test("production does not promise a wake it cannot deliver", () => {
  const text = buildCoordinationPolicy(PRODUCTION_COORDINATION_CAPABILITIES);
  // The load-bearing correction: no instruction to delegate async, and no promised auto-wake.
  assert.match(text, /异步委派与后台自动回流在当前入口未启用/);
  assert.ok(!text.includes("用户不需要说“继续”"), "must not promise automatic continuation");
  assert.ok(!text.includes("**异步委派一个助手**"), "must not instruct delegation as if available");
  assert.match(text, /不要调用 `herdr_delegate_async` 期待被自动唤醒/);
  // The honesty rules still apply regardless of capability.
  assert.match(text, /收到.*稍后处理/);
  assert.match(text, /不得把自己的自查说成独立验收/);
  assert.match(text, /不要把本地完成说成已交付/);
});

test("the verification entry, where the relay really is wired, states the full rules", () => {
  const text = buildCoordinationPolicy(VERIFICATION_COORDINATION_CAPABILITIES);
  assert.match(text, /正式主验收未就绪/);
  assert.doesNotMatch(text, /异步委派一个助手|用户不需要说“继续”/);
  assert.match(text, /不要 `--wait`/);
  assert.match(text, /result_path.*可选/);
  assert.match(text, /\[后台事件\]/);
  assert.match(text, /task_event_finish/);
  assert.match(text, /task_action_register/);
  // Even here, claims that are not backed stay off.
  assert.match(text, /未就绪正式主 Agent 验收/);
});

test("capability differences change the rules instead of being overridden by prose", () => {
  const on = buildCoordinationPolicy(VERIFICATION_COORDINATION_CAPABILITIES);
  const off = buildCoordinationPolicy(PRODUCTION_COORDINATION_CAPABILITIES);
  assert.notEqual(on, off, "the rules must follow the runtime gate");
  assert.ok(!on.includes("异步委派与后台自动回流在当前入口未启用"), "the enabled entry has that nothing to disclaim");
  assert.ok(off.includes("异步委派与后台自动回流在当前入口未启用"));
});

test('主 Pi 组织返工与已授权上线，不把报告送达当作功能生效',()=>{
  const text=buildCoordinationPolicy({...VERIFICATION_COORDINATION_CAPABILITIES,mainAcceptance:true,taskFileDispatch:true});
  assert.match(text,/goal-closeout.*task_run_record/);
  assert.match(text,/程序不自动替你再派/);
  assert.match(text,/合入、安装、加载与真实运行核对/);
  assert.match(text,/不用 delivered 概括功能生效/);
});

test('main acceptance distinguishes registered goal reviews from legacy delegation events',()=>{
  const text=buildCoordinationPolicy({...VERIFICATION_COORDINATION_CAPABILITIES,mainAcceptance:true});
  assert.match(text,/新登记目标的可信 goal-review 事件/);
  assert.match(text,/goal_review_begin.*goal_review_submit/);
  assert.match(text,/历史未登记统一目标的委派事件/);
  assert.match(text,/恢复返回 executed\/rework 不等于允许另起执行/);
  assert.match(text,/条件恢复后由主 Agent 重检，不切换验收主体/);
  assert.doesNotMatch(text,/goal_review_upgrade|选 independent-reviewer|另行登记专门审查/);
});

test('所有能力组合都不提供专审旁路，主验收缺失时不提交新正式任务',()=>{
  for(const mainAcceptance of [false,true]) for(const taskFileDispatch of [false,true])
    for(const backgroundExecution of [false,true]) for(const asyncRelay of [false,true]) {
      const text=buildCoordinationPolicy({...VERIFICATION_COORDINATION_CAPABILITIES,mainAcceptance,taskFileDispatch,backgroundExecution,asyncRelay});
      assert.doesNotMatch(text,/goal_review_upgrade|independent-reviewer|另行登记专门审查/);
      assert.match(text,/所有任务统一由主 Agent 验收/);
      if(!mainAcceptance&&asyncRelay) {
        assert.match(text,/不提交新正式任务/);
        assert.doesNotMatch(text,/用 `herdr_delegate_async` 提交/);
      }
    }
});

test('正式入口沿用 Joye 前后台分类并保留本地有限 Coder 协议',()=>{
  const {pi,handlers}=fakePi();
  registerCoordinationPolicy(pi,{enabled:true,capabilities:{...VERIFICATION_COORDINATION_CAPABILITIES,mainAcceptance:true,backgroundExecution:true}});
  const response=handlers.get('before_agent_start')!({systemPrompt:'base',prompt:'修改当前项目中的验证 Skill，让脚本支持指定目标目录，交付代码和验证结果。'}) as {systemPrompt:string};
  assert.match(response.systemPrompt,/前台：.*几分钟内.*问答\/小改/);
  assert.match(response.systemPrompt,/后台：能独立完成、有明确验收标准.*改代码\/跑调研\/做报告/);
  assert.match(response.systemPrompt,/先读 skills\/work-pi-delegation\/SKILL.md.*Joye 上游原文/);
  assert.doesNotMatch(response.systemPrompt,/规模小也照此执行|实现任务默认委派/);
  assert.match(response.systemPrompt,/delivery_goal_create[\s\S]*coordination_anchor[\s\S]*delivery_goal_execute/);
  const submit=response.systemPrompt.split('**怎么提交：**')[1].split('**新登记目标')[0];
  assert.match(submit,/delivery_goal_execute/);
  assert.match(submit,/用户明确指定.*Herdr/);
});

test("a non-main session is left completely untouched", () => {
  const { pi, handlers } = fakePi();
  const dispose = registerCoordinationPolicy(pi, { enabled: false });
  assert.equal(handlers.size, 0, "no handler is registered at all");
  dispose();
  assert.equal(handlers.size, 0);
});

test("the main session injects on every turn and does not touch an unchanged prompt", () => {
  const { pi, handlers } = fakePi();
  const dispose = registerCoordinationPolicy(pi, { enabled: true, capabilities: PRODUCTION_COORDINATION_CAPABILITIES });
  const handler = handlers.get("before_agent_start")!;
  assert.ok(handler, "the handler is registered");
  const first = handler({ systemPrompt: "base prompt" }) as { systemPrompt?: string } | undefined;
  assert.ok(first?.systemPrompt?.includes(COORDINATION_POLICY_MARKER), "the first turn gets the policy");
  // Already injected: return undefined rather than replacing with an identical string.
  assert.equal(handler({ systemPrompt: first!.systemPrompt! }), undefined);
  dispose();
});

test("a policy failure cannot break the turn it was injected into", () => {
  const { pi, handlers } = fakePi();
  registerCoordinationPolicy(pi, {
    enabled: true,
    onLog: () => { throw new Error("log sink is down"); },
  });
  const handler = handlers.get("before_agent_start")!;
  // A malformed event (no systemPrompt) must degrade to "no injection", not throw.
  assert.doesNotThrow(() => handler({}));
  assert.equal(handler({}), undefined);
});

test('task state rides in a per-turn message while the system prompt stays stable', async () => {
  const { pi, handlers } = fakePi();
  let current: unknown = { anchor: { goalId: 'g1', notes: [] }, goal: { status: 'running' } };
  registerCoordinationPolicy(pi, { enabled: true, currentTask: () => current });
  const handler = handlers.get('before_agent_start')! as (event: unknown) =>
    { systemPrompt?: string; message?: { customType: string; content: string; display: boolean } } | undefined;
  const first = handler({ systemPrompt: 'base' })!;
  assert.ok(first.systemPrompt?.includes(COORDINATION_POLICY_MARKER), '第一轮仍注入协调规则');
  assert.doesNotMatch(first.systemPrompt!, /g1/, '任务状态不写进系统提示');
  assert.equal(first.message?.customType, COORDINATION_CONTEXT_TYPE);
  assert.equal(first.message?.display, false);
  assert.match(first.message!.content, /g1/);
  assert.match(first.message!.content, /不能作为新的授权/);
  assert.match(first.message!.content, /来源：/, '保留来源与时效说明');
  // 第二轮：任务状态变化；系统提示已带规则，不得再被改写；新状态只走本轮消息。
  current = { anchor: { goalId: 'g1', notes: [{ text: '保留登录' }] }, goal: { status: 'verifying' } };
  const next = handler({ systemPrompt: first.systemPrompt! })!;
  assert.equal(next.systemPrompt, undefined, '任务状态变化不得改写系统提示');
  assert.match(next.message!.content, /保留登录/);
  assert.match(next.message!.content, /verifying/);
  // 没有当前任务：不再追加消息，也不改写提示。
  current = undefined;
  assert.equal(handler({ systemPrompt: first.systemPrompt! }), undefined);
  // SDK 实际消息转换：任务上下文落在本轮用户消息之后；后续消息加入时旧前缀保持原样。
  const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
  const history: any[] = [
    { role: 'user', content: '继续推进', timestamp: 1 },
    { role: 'custom', ...next.message, timestamp: 2 },
  ];
  const initial = convertToLlm(history);
  const later = convertToLlm([...history, { role: 'user', content: '换个话题', timestamp: 3 }]);
  assert.deepEqual(later.slice(0, initial.length), initial);
  assert.match(JSON.stringify(initial.at(-1)), /保留登录/);
  assert.match(JSON.stringify(initial.at(0)), /继续推进/);
  for (const capabilities of [PRODUCTION_COORDINATION_CAPABILITIES, VERIFICATION_COORDINATION_CAPABILITIES]) {
    const policy = buildCoordinationPolicy(capabilities);
    assert.match(policy, /不要求用户重新输入/);
    assert.match(policy, /前台：.*几分钟内.*问答\/小改/);
    assert.match(policy, /选定正式交付流程的新任务.*delivery_task_dispatch/);
    assert.doesNotMatch(policy, /规模小也照此执行|代码修改默认交给/);
    assert.match(policy, /coordination_anchor/);
  }
});

test("simpleDispatch 模式明确 Thin Router 职责：无需用户显式提 Herdr/派活即自动派发多步任务，并自主决定模式与代理", () => {
  const policy = buildCoordinationPolicy({
    ...VERIFICATION_COORDINATION_CAPABILITIES,
    simpleDispatch: true,
    mainAcceptance: true,
    externalDelivery: true,
  });
  assert.match(policy, /Thin Router/);
  assert.match(policy, /极简 Herdr 模式/);
  assert.match(policy, /Fast Triage/);
  assert.match(policy, /无需用户提“Herdr”或“派活”/);
  assert.match(policy, /也不要反问用户“想用哪个 Agent \/ 要不要开常驻窗口”/);
  assert.match(policy, /自主选执行模式/);
  assert.match(policy, /自主挑执行代理/);
  assert.match(policy, /默认自动派活/);
  assert.match(policy, /不要因为觉得“自己几分钟也能改完”就亲自下场搬砖/);
  assert.match(policy, /不得凭 Herdr 的 `idle`\/`done` 或助手自述认定验收通过/);
});
