import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WorkStore } from "../src/store.ts";

test("an already loaded legacy watcher cannot overwrite a running task with success", () => {
  const path = join(mkdtempSync(join(tmpdir(), "legacy-watcher-")), "state.db");
  const store = new WorkStore(path);
  const task = store.createTask("Build blog", "coder");
  store.setTaskStatus(task.id, "running");
  const legacy = new DatabaseSync(path);
  try {
    legacy.prepare("UPDATE tasks SET status='succeeded',result='old output' WHERE id=?").run(task.id);
    assert.equal(store.getTask(task.id).status, "running");
    assert.equal(store.getTask(task.id).result, null);
    assert.equal(store.setTaskStatus(task.id, "succeeded", "wait returned").status, "succeeded");
  } finally { legacy.close(); store.close(); }
});

test("stores a delegated task and its evidence", () => {
  const store = new WorkStore(":memory:");
  const task = store.createTask("Review authentication", "reviewer");
  store.setTaskStatus(task.id, "running");
  store.recordEvent("delegated", "Sent to reviewer", { branch: "main" }, task.id);
  store.setTaskRuntime(task.id, "blocked", "w1:p2", "Allow this command?");
  const completed = store.setTaskStatus(task.id, "succeeded", "Found two issues");

  assert.equal(completed.status, "succeeded");
  assert.equal(completed.result, "Found two issues");
  assert.equal(completed.agentState, "blocked");
  assert.equal(completed.paneId, "w1:p2");
  assert.equal(store.recentTasks()[0].id, task.id);
  assert.deepEqual(store.recentEvents()[0].details, { branch: "main" });
  assert.equal(store.eventsForTask(task.id).length, 1);
  store.close();
});

test("caps history queries", () => {
  const store = new WorkStore(":memory:");
  for (let index = 0; index < 110; index += 1) store.createTask(`Task ${index}`);
  assert.equal(store.recentTasks(1).length, 1);
  assert.equal(store.recentTasks(1000).length, 100);
  store.close();
});

test("persists the selected Telegram agent", () => {
  const store = new WorkStore(":memory:");
  assert.equal(store.getPreference("telegram.selected_agent"), undefined);
  store.setPreference("telegram.selected_agent", "coder");
  assert.equal(store.getPreference("telegram.selected_agent"), "coder");
  store.setPreference("telegram.selected_agent", "reviewer");
  assert.equal(store.getPreference("telegram.selected_agent"), "reviewer");
  store.close();
});
