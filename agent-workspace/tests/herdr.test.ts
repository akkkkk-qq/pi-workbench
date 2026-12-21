import assert from "node:assert/strict";
import test from "node:test";
import {
  HerdrClient,
  HerdrError,
  isAgentGone,
  isHerdrAbortError,
  systemRunner,
  type CommandRunner,
} from "../src/herdr.ts";

/** The exact envelope the CLI writes to stderr before exiting non-zero. */
function envelope(code: string, message: string): string {
  return JSON.stringify({ error: { code, message }, id: "cli:agent:get" });
}

test("a CLI failure keeps its error code instead of being flattened into unreadable text", async () => {
  // A real failing process, so execFile's error shape is exercised rather than assumed.
  const script = `process.stderr.write(${JSON.stringify(envelope("agent_not_found", "agent target wE:p3 not found"))}); process.exit(1);`;
  const failure = await systemRunner.run(process.execPath, ["-e", script], 15_000).then(
    () => { throw new Error("the command was expected to fail"); },
    (error: unknown) => error,
  );

  assert.ok(isAgentGone(failure), `an agent_not_found exit must be recognisable, got ${String(failure)}`);
  assert.equal((failure as Error).message, "agent target wE:p3 not found",
    "a human should read the CLI's message, not the raw JSON envelope");
});

test("a failure without a recognisable envelope is not mistaken for a missing agent", async () => {
  const failure = await systemRunner.run(
    process.execPath, ["-e", "process.stderr.write('herdr exploded'); process.exit(3);"], 15_000,
  ).then(
    () => { throw new Error("the command was expected to fail"); },
    (error: unknown) => error,
  );

  assert.equal(isAgentGone(failure), false);
  assert.match((failure as Error).message, /herdr exploded/);
});

test("rejects self delegation by resolved pane and rejects busy agents before prompt", async () => {
  const previous = process.env.HERDR_PANE_ID;
  process.env.HERDR_PANE_ID = "wE:p3";
  let prompts = 0;
  const client = new HerdrClient({ async run(_file, args) {
    if (args[1] === "prompt") prompts++;
    return { stdout: JSON.stringify({ result: { agent: { pane_id: args[2] === "self-name" ? "wE:p3" : "wE:p4", state: "working" } } }), stderr: "" };
  } });
  try {
    await assert.rejects(client.delegate("self-name", "build"), /自己/);
    await assert.rejects(client.delegate("other", "build"), /working/);
    assert.equal(prompts, 0);
  } finally {
    if (previous === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = previous;
  }
});

test("accepts the alphanumeric pane ids returned by Windows Herdr", async () => {
  const client = new HerdrClient({ async run(_file, args) {
    assert.equal(args[2], "wD:p2");
    return { stdout: JSON.stringify({ result: { agent: { pane_id: "wD:p2", agent_status: "idle" } } }), stderr: "" };
  } });
  assert.equal((await client.getAgent("wD:p2")).paneId, "wD:p2");
});

test("maps Herdr agent list JSON", async () => {
  const runner: CommandRunner = {
    async run() {
      return {
        stdout: JSON.stringify({ result: { agents: [{ name: "reviewer", pane_id: "w1:p2", kind: "codex", state: "idle" }] } }),
        stderr: "",
      };
    },
  };
  const agents = await new HerdrClient(runner).listAgents();
  assert.deepEqual(agents[0], {
    name: "reviewer",
    paneId: "w1:p2",
    kind: "codex",
    state: "idle",
    raw: { name: "reviewer", pane_id: "w1:p2", kind: "codex", state: "idle" },
  });
});

test("maps current Herdr agent and agent_status fields", async () => {
  const runner: CommandRunner = {
    async run() {
      return {
        stdout: JSON.stringify({
          result: {
            agents: [{ agent: "pi", pane_id: "w3:p1", agent_status: "working" }],
          },
        }),
        stderr: "",
      };
    },
  };

  const agents = await new HerdrClient(runner).listAgents();

  assert.equal(agents[0]?.name, "pi");
  assert.equal(agents[0]?.paneId, "w3:p1");
  assert.equal(agents[0]?.state, "working");
  assert.equal(agents[0]?.kind, "pi");
});

test('cancelling a Pi uses its interrupt key rather than its clear-editor key',async()=>{
  const calls:string[][]=[];
  const client=new HerdrClient({async run(_file,args){calls.push(args);return {stdout:JSON.stringify({result:{agent:{agent:'pi',pane_id:'w3:p1',agent_status:'working'}}}),stderr:''};}});
  await client.cancel('w3:p1');
  assert.deepEqual(calls.at(-1),['agent','send-keys','w3:p1','esc']);
});

test('a replaced actor is rejected at the last cancellation check without sending keys',async()=>{
  const calls:string[][]=[];
  const client=new HerdrClient({async run(_file,args){calls.push(args);return {stdout:JSON.stringify({result:{agent:{agent:'pi',pane_id:'w3:p1',agent_status:'working',agent_session:{kind:'id',value:'replacement'}}}}),stderr:''};}});
  await assert.rejects(client.cancel('w3:p1',{paneId:'w3:p1',agentSession:{kind:'id',value:'original'}}),/未发送中断/);
  assert.ok(calls.every(args=>args[1]!=='send-keys'));
});

test("passes prompts as an argument without shell interpolation", async () => {
  const captured: string[][] = [];
  const runner: CommandRunner = {
    async run(_file, args) {
      captured.push(args);
      if (args[1] === "get") return { stdout: '{"agent":{"state":"idle"}}', stderr: "" };
      return args[1] === "prompt"
        ? { stdout: JSON.stringify({ result: { agent: { state: "done" } } }), stderr: "" }
        : { stdout: "done", stderr: "" };
    },
  };
  const prompt = "Inspect `whoami` and $(hostname) literally";
  const result = await new HerdrClient(runner).delegate("reviewer", prompt, 20_000);
  assert.deepEqual(result, { state: "done", output: "done", paneId: undefined });
  assert.equal(captured[1][3], prompt);
  assert.deepEqual(captured[2], [
    "agent", "read", "reviewer", "--source", "recent-unwrapped", "--lines", "120",
  ]);
});

test("reports a blocked agent with its visible question", async () => {
  const runner: CommandRunner = {
    async run(_file, args) {
      if (args[1] === "get") return { stdout: '{"agent":{"state":"idle"}}', stderr: "" };
      return args[1] === "prompt"
        ? { stdout: JSON.stringify({ result: { agent: { state: "blocked" } } }), stderr: "" }
        : { stdout: "Allow this command?", stderr: "" };
    },
  };
  const result = await new HerdrClient(runner).delegate("reviewer", "run checks");
  assert.equal(result.state, "blocked");
  assert.match(result.output, /Allow this command/u);
});

test("maps current Herdr agent_status after delegation", async () => {
  const runner: CommandRunner = {
    async run(_file, args) {
      if (args[1] === "get") return { stdout: '{"agent":{"state":"idle"}}', stderr: "" };
      return args[1] === "prompt"
        ? { stdout: JSON.stringify({ result: { agent: { agent_status: "done" } } }), stderr: "" }
        : { stdout: "done", stderr: "" };
    },
  };

  const result = await new HerdrClient(runner).delegate("reviewer", "run checks");

  assert.equal(result.state, "done");
});

test("replies only to a blocked agent through its pane", async () => {
  const captured: string[][] = [];
  const runner: CommandRunner = {
    async run(_file, args) {
      captured.push(args);
      return args[1] === "get"
        ? { stdout: JSON.stringify({ result: { agent: { state: "blocked", pane_id: "w1:p2" } } }), stderr: "" }
        : { stdout: "{}", stderr: "" };
    },
  };
  await new HerdrClient(runner).reply("reviewer", "yes");
  assert.deepEqual(captured.slice(1), [
    ["pane", "send-text", "w1:p2", "yes"],
    ["agent", "send-keys", "reviewer", "enter"],
  ]);
});

test("rejects invalid agent targets", async () => {
  const runner: CommandRunner = { async run() { throw new Error("must not run"); } };
  await assert.rejects(
    () => new HerdrClient(runner).delegate("reviewer; calc", "task"),
    /agent name or pane id/u,
  );
});

test("creates a named Pi agent in a new Herdr pane", async () => {
  const captured: string[][] = [];
  const previousEnv = process.env.HERDR_ENV;
  const previousPane = process.env.HERDR_PANE_ID;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "w1:p1";
  const runner: CommandRunner = {
    async run(_file, args) {
      captured.push(args);
      if (args[0] === "agent" && args[1] === "list") return { stdout: '{"result":{"agents":[]}}', stderr: "" };
      if (args[0] === "pane" && args[1] === "split") return { stdout: '{"result":{"pane":{"pane_id":"w1:p2"}}}', stderr: "" };
      if (args[0] === "agent" && args[1] === "get") return { stdout: '{"result":{"agent":{"name":"coder-1234","pane_id":"w1:p2","state":"idle"}}}', stderr: "" };
      return { stdout: "{}", stderr: "" };
    },
  };
  try {
    const agent = await new HerdrClient(runner).ensurePiAgent("coder-1234", "D:\\Game\\work-pi");
    assert.equal(agent.paneId, "w1:p2");
    assert.deepEqual(captured[1], [
      "pane", "split", "--pane", "w1:p1", "--direction", "down", "--ratio", "0.5",
      "--cwd", "D:\\Game\\work-pi", "--no-focus",
    ]);
    assert.deepEqual(captured[2], [
      "agent", "start", "coder-1234", "--kind", "pi", "--pane", "w1:p2", "--timeout", "120000",
    ]);
  } finally {
    if (previousEnv === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = previousEnv;
    if (previousPane === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = previousPane;
  }
});

test('Claude 只确认本次窗格内显示的目标工作树', async t => {
  const oldEnv = process.env.HERDR_ENV, oldPane = process.env.HERDR_PANE_ID;
  process.env.HERDR_ENV = '1'; process.env.HERDR_PANE_ID = 'w1:p1';
  t.after(() => {
    if (oldEnv === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = oldEnv;
    if (oldPane === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = oldPane;
  });
  const cwd = 'C:/isolated/test-worktree';
  for (const displayed of ['C:/another/worktree', cwd]) {
    const keys: string[] = [];
    const client = new HerdrClient({async run(_file, args) {
      const json = (result: unknown) => ({stdout: JSON.stringify({result}), stderr: ''});
      switch (args[1]) {
        case 'list': return json({agents: []});
        case 'split': return json({pane: {pane_id: 'w1:p2'}});
        case 'start': throw new HerdrError('agent_not_ready', 'blocked during startup');
        case 'get': return json({agent: {agent: 'claude', name: 'worker', pane_id: 'w1:p2',
          agent_status: keys.includes('enter') ? 'idle' : 'blocked', cwd, terminal_id: 'term-test',
          launch_pending: !keys.includes('enter'), agent_session: keys.includes('enter') ? {kind: 'id', value: 'session'} : undefined}});
        case 'read': return {stdout: `Accessing workspace:\n${displayed}\nQuick safety check:\n❯ ${keys.includes('up') ? 'Yes, I trust this folder' : 'No, exit'}\nEnter to confirm`, stderr: ''};
        case 'send-keys': keys.push(args[3]!); return json({});
        default: throw Error(args.join(' '));
      }
    }});
    const start = client.ensureAgent('worker', cwd, 'claude', {confirmClaudeWorktree: true});
    if (displayed === cwd) {
      assert.equal((await start).state, 'idle');
      assert.deepEqual(keys, ['up', 'enter']);
    } else {
      await assert.rejects(start, /blocked during startup/);
      assert.deepEqual(keys, []);
    }
  }
});

test("waitAgent 正确组装可重复 --until 参数、容忍前置杂音并区分超时与缺失目标", async () => {
  const captured: string[][] = [];
  const runner: CommandRunner = {
    async run(_file, args) {
      captured.push(args);
      if (args[2] === "w1:p9") {
        return {
          stdout: `Pi runtime: pi-1.4.0\n${JSON.stringify({
            id: "cli:agent:wait",
            result: {
              type: "agent_info",
              agent: { agent: "claude", name: "coder-1", pane_id: "w1:p9", agent_status: "idle", state_change_seq: 12 },
            },
          })}`,
          stderr: "",
        };
      }
      if (args[2] === "w1:p8") {
        throw new HerdrError("timeout", "timed out waiting for agent status");
      }
      throw new HerdrError("agent_not_found", `agent target ${args[2]} not found`);
    },
  };
  const client = new HerdrClient(runner);

  const matched = await client.waitAgent("w1:p9", { until: ["idle", "done", "blocked"], timeoutMs: 15_000 });
  assert.equal(matched.matched, true);
  if (matched.matched) {
    assert.equal(matched.agent.paneId, "w1:p9");
    assert.equal(matched.agent.state, "idle");
    assert.equal(matched.agent.kind, "claude");
  }
  assert.deepEqual(captured[0], [
    "agent", "wait", "w1:p9",
    "--until", "idle", "--until", "done", "--until", "blocked",
    "--timeout", "15000",
  ]);

  const timedOut = await client.waitAgent("w1:p8", { until: ["working"], timeoutMs: 3_000 });
  assert.deepEqual(timedOut, { matched: false, reason: "timeout" });

  const goneErr = await client.waitAgent("w1:p7", { timeoutMs: 2_000 }).then(
    () => { throw new Error("expected agent_not_found"); },
    (e: unknown) => e,
  );
  assert.equal(isAgentGone(goneErr), true);

  await assert.rejects(() => client.waitAgent("bad;target"), /agent name or pane id/u);
  await assert.rejects(() => client.waitAgent("w1:p9", { until: ["bogus"] }), /不支持的 Herdr 等待状态/u);
});

test("systemRunner 通过 AbortSignal 中止真实常驻子进程后及时退出且无残留孤儿", async () => {
  const ac = new AbortController();
  let childPid: number | undefined;
  const startedAt = Date.now();

  // 子进程立即向临时文件写出自身 PID，随后保持常驻直至被外部 AbortSignal 终止。
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "herdr-abort-smoke-"));
  const pidFile = join(dir, "pid.txt");
  try {
    const script = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 10_000);`;
    const runPromise = systemRunner.run(process.execPath, ["-e", script], 30_000, { signal: ac.signal });

    // 等子进程落盘 PID 后立刻中止。
    for (let i = 0; i < 40; i++) {
      try {
        const text = readFileSync(pidFile, "utf8").trim();
        if (/^\d+$/u.test(text)) {
          childPid = Number(text);
          break;
        }
      } catch { /* 尚未落盘 */ }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(childPid && childPid > 0, "子进程应已启动并写出 PID");

    const abortAt = Date.now();
    ac.abort();
    const err = await runPromise.then(
      () => { throw new Error("expected abort error"); },
      (e: unknown) => e,
    );
    assert.equal(isHerdrAbortError(err), true, `应识别为 AbortError，实际得到 ${String(err)}`);
    assert.equal(isAgentGone(err), false);
    assert.ok(Date.now() - abortAt < 2_000, `中止应在 2s 内完成，耗时 ${Date.now() - startedAt}ms`);

    // 等待短时间供操作系统回收进程表，确认无残留进程。
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch (probeErr) {
        if ((probeErr as NodeJS.ErrnoException).code === "ESRCH") {
          alive = false;
          break;
        }
        throw probeErr;
      }
    }
    assert.equal(alive, false, `子进程 ${childPid} 中止后不应继续存活`);
  } finally {
    if (childPid) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* 已退出 */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
