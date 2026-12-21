import assert from "node:assert/strict";
import test from "node:test";
import { HerdrError, type HerdrClient } from "../src/herdr.ts";
import { WorkStore } from "../src/store.ts";
import { TaskCoordinator } from "../src/tasks.ts";

/** A running task bound to a pane, the shape a Herdr restart leaves behind. */
function runningTask() {
  const store = new WorkStore(":memory:");
  const task = store.createTask("Run checks", "wE:p3");
  store.setTaskStatus(task.id, "running");
  store.setTaskRuntime(task.id, "idle", "wE:p3");
  return { store, task };
}

test("refresh records working state without reading scrollback", async () => {
  const { store, task } = runningTask();
  let reads = 0;
  const herdr = {
    async getAgent() { return { state: "working", paneId: "wE:p3" }; },
    async readAgent() { reads++; throw Error("cannot read 120 lines while working"); },
  } as unknown as HerdrClient;
  try {
    const result = await new TaskCoordinator(store, herdr).refresh(task.id);
    assert.equal(result.agentState, "working");
    assert.equal(result.status, "running");
    assert.equal(reads, 0);
  } finally { store.close(); }
});

test("a failed scrollback read preserves the observed state without completing the task", async () => {
  const { store, task } = runningTask();
  const herdr = {
    async getAgent() { return { state: "done", paneId: "wE:p3" }; },
    async readAgent() { throw Error("read unavailable"); },
  } as unknown as HerdrClient;
  try {
    await assert.rejects(new TaskCoordinator(store, herdr).refresh(task.id), /read unavailable/);
    assert.equal(store.getTask(task.id).agentState, "done");
    assert.equal(store.getTask(task.id).status, "running");
  } finally { store.close(); }
});

test("a task whose agent is already gone can still be cancelled", async () => {
  const { store, task } = runningTask();
  // Nothing is left to stop, so the requested end state is the one being recorded. Refusing
  // here would leave the operator with no way to clear a task whose pane no longer exists.
  const herdr = {
    async cancel() { throw new HerdrError("agent_not_found", "agent target wE:p3 not found"); },
  } as unknown as HerdrClient;
  try {
    const cancelled = await new TaskCoordinator(store, herdr).cancel(task.id);
    assert.equal(cancelled.status, "cancelled");
  } finally { store.close(); }
});

test("a cancel that fails for any other reason still fails loudly", async () => {
  const { store, task } = runningTask();
  const herdr = {
    async cancel() { throw new Error("herdr exploded"); },
  } as unknown as HerdrClient;
  try {
    await assert.rejects(new TaskCoordinator(store, herdr).cancel(task.id), /herdr exploded/);
    assert.equal(store.getTask(task.id).status, "running",
      "a task must not be recorded as cancelled when the stop never happened");
  } finally { store.close(); }
});
