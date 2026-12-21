import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { delegateAsync, observeDelegation } from "../src/coordinator.ts";
import { DelegationLedger, describeArtifact, publishResult, resultFileHash, resultHash, type DelegationResult } from "../src/delegation.ts";
import { HerdrClient, HerdrError, type CommandRunner } from "../src/herdr.ts";
import { RelayInbox } from "../src/relay-inbox.ts";

/** A fake Herdr CLI: agent `get` answers with a state, `prompt` is the submission under test. */
function fakeHerdr(script: { state?: string; promptError?: Error } = {}) {
  const prompts: string[][] = [];
  const runner: CommandRunner = {
    async run(_file, args) {
      if (args[0] === "agent" && args[1] === "get") {
        return { stdout: JSON.stringify({ result: { agent: { name: "helper", pane_id: "w1:p2", state: script.state ?? "idle" } } }), stderr: "" };
      }
      if (args[0] === "agent" && args[1] === "prompt") {
        prompts.push(args);
        if (script.promptError) throw script.promptError;
        return { stdout: "{}", stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    },
  };
  return { herdr: new HerdrClient(runner), prompts };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "delegation-test-"));
}

function resultFor(delegationId: string, artifacts: DelegationResult["artifacts"], overrides: Partial<DelegationResult> = {}): DelegationResult {
  return {
    schemaVersion: 1, delegationId, runId: "run-1", resultVersion: 1, outcome: "completed",
    summary: "已完成", issues: [], artifacts, sources: [],
    checks: [{ name: "build", passed: true, evidence: "exit 0" }], decisionsRequired: [],
    publishedAt: "2026-09-21T00:00:00.000Z", ...overrides,
  };
}

test("a submission is confirmed without waiting, and the CLI call proves only admission", async () => {
  const { herdr, prompts } = fakeHerdr();
  const ledger = new DelegationLedger(":memory:");
  const record = await delegateAsync(herdr, ledger, { target: "helper", prompt: "do the thing" });
  assert.equal(record.submitState, "confirmed");
  assert.equal(prompts.length, 1);
  // The prompt is submitted without --wait: submission is separated from waiting.
  assert.ok(!prompts[0]!.includes("--wait"), "no --wait on the async path");
  assert.equal(ledger.active().length, 1, "the pane is occupied until the work resolves");
});

test("a lost submit response stays unknown and keeps the pane, so it is reconciled not resent", async () => {
  const { herdr } = fakeHerdr({ promptError: new Error("ETIMEDOUT: response lost") });
  const ledger = new DelegationLedger(":memory:");
  const record = await delegateAsync(herdr, ledger, { target: "helper", prompt: "x" });
  assert.equal(record.submitState, "unknown", "a timeout may or may not have been submitted");
  assert.equal(ledger.active().length, 1, "occupancy is kept: the helper may be running");
  assert.equal(ledger.unresolved().length, 1, "it appears on the reconciliation worklist");
});

test("an explicit refusal is provably not submitted and frees the pane", async () => {
  const { herdr } = fakeHerdr({ promptError: new HerdrError("agent_blocked", "agent is blocked") });
  const ledger = new DelegationLedger(":memory:");
  const record = await delegateAsync(herdr, ledger, { target: "helper", prompt: "x" });
  assert.equal(record.submitState, "rejected");
  assert.equal(record.submitErrorCode, "agent_blocked", "the machine code is persisted, not flattened");
  assert.equal(ledger.active().length, 0, "a refusal releases the pane");
});

test("two delegations cannot race for one pane", async () => {
  const { herdr } = fakeHerdr();
  const ledger = new DelegationLedger(":memory:");
  await delegateAsync(herdr, ledger, { target: "helper", prompt: "first" });
  await assert.rejects(() => delegateAsync(herdr, ledger, { target: "helper", prompt: "second" }), /同一个? pane|已经被另一个受管委派占用|不允许两个活跃委派/);
});

test("a helper that finishes after a lost submit response is discovered, not lost", async () => {
  const { herdr } = fakeHerdr({ promptError: new Error("timeout") });
  const ledger = new DelegationLedger(":memory:");
  const inbox = new RelayInbox(":memory:");
  const dir = tempDir();
  try {
    const record = await delegateAsync(herdr, ledger, { target: "helper", prompt: "x", resultPath: join(dir, "result-v1.json") });
    assert.equal(record.submitState, "unknown");
    // Later the helper publishes a result; observing finds it even though submission was uncertain.
    const artifactPath = join(dir, "out.txt");
    writeFileSync(artifactPath, "produced");
    publishResult(dir, resultFor(record.id, [describeArtifact(artifactPath)], {runId: record.runId!}));
    const observed = await observeDelegation(herdr, ledger, inbox, record.id);
    assert.equal(observed.kind, "result");
    assert.equal(inbox.listPending(5).length, 1, "a durable event was raised for review");
    // Observing again converges on the same event instead of raising a second one.
    const again = await observeDelegation(herdr, ledger, inbox, record.id);
    assert.equal(again.kind, "result");
    assert.equal(inbox.listPending(5).length, 1, "re-observing the same result version is idempotent");
  } finally { rmSync(dir, { recursive: true, force: true }); ledger.close(); inbox.close(); }
});

test("settling without a result is an anomaly, never a success", async () => {
  const { herdr } = fakeHerdr({ state: "done" });
  const ledger = new DelegationLedger(":memory:");
  const inbox = new RelayInbox(":memory:");
  try {
    const record = await delegateAsync(herdr, ledger, { target: "helper", prompt: "x", resultPath: join(tempDir(), "missing.json") });
    const observed = await observeDelegation(herdr, ledger, inbox, record.id);
    assert.equal(observed.kind, "done-without-result");
    const events = inbox.recent(5);
    assert.equal(events[0]?.kind, "attention", "done without a result raises an observation, not completion");
  } finally { ledger.close(); inbox.close(); }
});

test("result versions are immutable, idempotent and refuse conflicts", () => {
  const dir = tempDir();
  try {
    const artifact = join(dir, "artifact.txt");
    writeFileSync(artifact, "v1");
    const ref = describeArtifact(artifact);
    const first = publishResult(dir, resultFor("deleg-1", [ref]));
    const same = publishResult(dir, resultFor("deleg-1", [ref]));
    assert.equal(first.sha256, same.sha256, "republishing identical content converges");
    assert.throws(() => publishResult(dir, resultFor("deleg-1", [ref], { summary: "changed" })), /不可覆盖/);
    // A new version is a distinct, publishable envelope.
    const second = publishResult(dir, resultFor("deleg-1", [ref], { resultVersion: 2 }));
    assert.notEqual(first.path, second.path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the result file, the publish hash and the event revision are one identity", async () => {
  const { herdr } = fakeHerdr();
  const ledger = new DelegationLedger(":memory:");
  const inbox = new RelayInbox(":memory:");
  const dir = tempDir();
  try {
    const record = await delegateAsync(herdr, ledger, {
      target: "helper", prompt: "x", runId: "run-1", resultPath: join(dir, "result-v1.json"),
    });
    const artifact = join(dir, "a.txt");
    writeFileSync(artifact, "payload");
    const result = resultFor(record.id, [describeArtifact(artifact)], {runId: record.runId!});
    const published = publishResult(dir, result);

    // One value, three independent ways of computing it — that is what makes the two numbers in
    // the acceptance report checkable against each other instead of being unrelated.
    assert.equal(resultFileHash(published.path), published.sha256, "sha256 of the published bytes");
    assert.equal(resultHash(result), published.sha256, "sha256 of the canonical JSON content");
    assert.ok(!readFileSync(published.path, "utf8").endsWith("\n"), "no trailing newline, or the two hashes diverge");

    const observed = await observeDelegation(herdr, ledger, inbox, record.id);
    assert.equal(observed.kind, "result");
    assert.equal(observed.revision, `v1:${published.sha256}`, "the event revision embeds that same hash");
  } finally { rmSync(dir, { recursive: true, force: true }); ledger.close(); inbox.close(); }
});

test("an action registered before a crash is found and completed after the restart", () => {
  const dir = tempDir();
  const db = join(dir, "crash-action.db");
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "relay-inbox.ts")).href;
  const child = join(dir, "register.ts");
  writeFileSync(child, [
    `import { RelayInbox } from ${JSON.stringify(moduleUrl)};`,
    `const inbox = new RelayInbox(process.env.CRASH_DB!);`,
    `const owner = { generation: "gen-crashed", sessionId: "s", pid: process.pid };`,
    `const id = inbox.enqueue({ kind: "result", subject: "s1" });`,
    `const claim = inbox.claim(id, owner)!; inbox.consume(id, claim.token, {message:true}); Object.assign(owner, {token:claim.token});`,
    `const action = inbox.registerAction({ eventId: id, kind: "deliver", owner, currentGeneration: "gen-crashed" });`,
    `console.log(JSON.stringify({ eventId: id, actionId: action.actionId, state: action.state }));`,
  ].join("\n"));
  const out = execFileSync(process.execPath, ["--import", "tsx", child], {
    cwd: process.cwd(), env: { ...process.env, CRASH_DB: db }, encoding: "utf8",
  });
  const first = JSON.parse(out.trim().split("\n").pop()!) as { eventId: string; actionId: string; state: string };
  assert.equal(first.state, "registered", "process A registered the follow-up and then died");

  // Process B: the action is still there, still outstanding, and the LIVE generation can finish it.
  const inbox = new RelayInbox(db);
  try {
    const found = inbox.findAction(first.eventId, "deliver");
    assert.equal(found?.actionId, first.actionId, "the registered action survives the crash");
    assert.equal(found?.state, "registered", "and is still outstanding, not silently completed");
    assert.deepEqual(inbox.actionsFor(first.eventId).map((action) => action.state), ["registered"]);
    const receipt = join(dir, 'local-action.txt');
    const done = inbox.executeLocalAction(first.actionId, () => {
      writeFileSync(receipt, 'local execution after restart', {flag: 'wx'});
      return JSON.stringify(describeArtifact(receipt));
    });
    assert.equal(readFileSync(receipt, 'utf8'), 'local execution after restart');
    assert.equal(done.state, "completed", "recovery drives registered -> completed");
  } finally { inbox.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a result published after cancellation cannot advance the task", async () => {
  const { herdr } = fakeHerdr();
  const ledger = new DelegationLedger(":memory:");
  const inbox = new RelayInbox(":memory:");
  const dir = tempDir();
  try {
    const record = await delegateAsync(herdr, ledger, { target: "helper", prompt: "x", resultPath: join(dir, "result-v1.json") });
    // The operator cancels while the helper is still working.
    ledger.release(record.id, "人工取消");
    // The helper publishes its result anyway — a late arrival that must not reach the main Pi.
    const artifact = join(dir, "late.txt");
    writeFileSync(artifact, "late work");
    publishResult(dir, resultFor(record.id, [describeArtifact(artifact)], {runId: record.runId!}));
    const observed = await observeDelegation(herdr, ledger, inbox, record.id);
    assert.equal(observed.kind, "gone", "cancelled delegation raises no event");
    // The event is raised, but the validity re-check retires it: a released delegation is not live.
    const stillLive = (subject: string): boolean => {
      try { const record = ledger.get(subject); return record.submitState !== "resolved" && record.submitState !== "rejected"; }
      catch { return true; }
    };
    assert.equal(inbox.expireStale((event) => stillLive(event.subject)), 0);
    assert.equal(inbox.listPending(5).length, 0, "a late result never becomes an actionable event");
  } finally { rmSync(dir, { recursive: true, force: true }); ledger.close(); inbox.close(); }
});

test("a claim survives a real process restart and is recovered, not lost", () => {
  const dir = tempDir();
  const db = join(dir, "restart.db");
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "relay-inbox.ts")).href;
  // 逻辑时钟控制租约和回退边界，真实子进程与文件数据库仍验证退出后的持久化。
  const child = join(dir, "crash.ts");
  writeFileSync(child, [
    `import { RelayInbox } from ${JSON.stringify(moduleUrl)};`,
    `const inbox = new RelayInbox(process.env.RESTART_DB!, { now: () => 1_000, leaseMs: 1_000, maxAttempts: 3, retryBackoffMs: 0 });`,
    `const id = inbox.enqueue({ kind: "result", subject: "restart-subject", runId: "run-1" });`,
    `const claim = inbox.claim(id, { generation: "gen-crashed", sessionId: "s", pid: process.pid });`,
    `console.log(JSON.stringify({ id, state: inbox.get(id)?.state, token: claim?.token ?? null }));`,
  ].join("\n"));
  const out = execFileSync(process.execPath, ["--import", "tsx", child], {
    cwd: process.cwd(), env: { ...process.env, RESTART_DB: db }, encoding: "utf8",
  });
  const first = JSON.parse(out.trim().split("\n").pop()!) as { id: string; state: string; token: string };
  assert.equal(first.state, "enqueued", "process A left the event claimed");
  assert.ok(first.token, "with a lease token");

  let now = 1_000;
  const inbox = new RelayInbox(db, { now: () => now, leaseMs: 1_000, maxAttempts: 3, retryBackoffMs: 300 });
  const owner2 = { generation: "gen-restarted", sessionId: "s2", pid: process.pid };
  try {
    assert.equal(inbox.get(first.id)?.state, "enqueued", "the claimed event is durable across the restart");
    assert.equal(inbox.recoverExpired().retried, 0, "the lease has not expired yet, so it is not stolen");
    assert.equal(inbox.claim(first.id, owner2), undefined, "a live lease still blocks a new owner");
    now = 1_999;
    assert.equal(inbox.recoverExpired().retried, 0, "the lease remains live until its deadline");
    assert.equal(inbox.claim(first.id, owner2), undefined, "the new owner cannot claim before lease expiry");
    now = 2_000;
    assert.equal(inbox.recoverExpired().retried, 1, "the expired claim is recovered at its deadline");
    assert.equal(inbox.get(first.id)?.state, "pending", "the recovered event is not lost");
    assert.equal(inbox.claim(first.id, owner2), undefined, "recovery honours the retry backoff rather than hot-looping");
    now = 2_299;
    assert.equal(inbox.claim(first.id, owner2), undefined, "the retry backoff blocks claims until its deadline");
    now = 2_300;
    const claimed = inbox.claim(first.id, owner2);
    assert.ok(claimed, "after the backoff a new owner takes the recovered event");
    assert.equal(claimed.event.id, first.id);
    assert.equal(claimed.attempt, 2);
    assert.notEqual(claimed.token, first.token, "the new owner receives a fresh lease token");
  } finally { inbox.close(); rmSync(dir, { recursive: true, force: true }); }
});
