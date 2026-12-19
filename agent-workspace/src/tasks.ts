import { isAgentGone, type HerdrClient } from "./herdr.ts";
import type { WorkEvent, WorkTask } from "./store.ts";
import { WorkStore } from "./store.ts";
import { browserWorkerInstructions } from './browser-worker.ts';

export class TaskCoordinator {
  constructor(readonly store: WorkStore, readonly herdr: HerdrClient) {}

  async delegate(target: string, prompt: string, timeoutMs: number): Promise<WorkTask> {
    const task = this.store.createTask(prompt, target);
    this.store.setTaskStatus(task.id, "running");
    this.store.recordEvent("delegated", `Delegated to ${target}`, { prompt }, task.id);
    try {
      const run = await this.herdr.delegate(target, prompt + browserWorkerInstructions({task_id:String(task.id),run_id:`legacy-${task.id}`}), timeoutMs);
      if(this.store.getTask(task.id).cancelRequested) return this.store.getTask(task.id);
      this.store.setTaskRuntime(task.id, run.state, run.paneId, run.output);
      if (run.state === "blocked") {
        this.store.recordEvent("blocked", `Task #${task.id} needs human input`, { output: run.output }, task.id);
        this.store.setTaskNotificationState(task.id, "blocked");
        return this.store.getTask(task.id);
      }
      if (run.state !== "done" && run.state !== "idle") {
        return this.store.getTask(task.id);
      }
      const completed = this.store.setTaskStatus(task.id, "succeeded", run.output);
      if(completed.status!=='succeeded')return completed;
      this.store.recordEvent("completed", `Task #${task.id} completed`, { result: run.output }, task.id);
      this.store.setTaskNotificationState(task.id, "succeeded");
      return completed;
    } catch (error) {
      if(this.store.getTask(task.id).cancelRequested) return this.store.getTask(task.id);
      const message = error instanceof Error ? error.message : String(error);
      this.store.setTaskStatus(task.id, "failed", undefined, message);
      this.store.recordEvent("failed", `Task #${task.id} failed`, { error: message }, task.id);
      this.store.setTaskNotificationState(task.id, "failed");
      throw error;
    }
  }

  async refresh(id: number): Promise<WorkTask> {
    const task = this.store.getTask(id);
    if (task.status !== "running" || !task.target) return task;
    const agent = await this.herdr.getAgent(task.paneId ?? task.target);
    // Persist the observation even if the optional terminal read fails or races a new turn.
    this.store.setTaskRuntime(id, agent.state ?? "unknown", agent.paneId);
    if (agent.state !== "idle" && agent.state !== "done") return this.store.getTask(id);
    const output = await this.herdr.readAgent(task.paneId ?? task.target);
    this.store.setTaskRuntime(id, agent.state ?? "unknown", agent.paneId, output || undefined);
    // A snapshot can be the idle state from before prompt submission or another
    // turn. Only the submitting waiter may settle this legacy task; snapshots
    // update observations, never establish completion or acceptance.
    return this.store.getTask(id);
  }

  async blocked(): Promise<WorkTask[]> {
    const tasks = await Promise.all(this.store.runningTasks().map(async (task) => {
      try { return await this.refresh(task.id); } catch { return task; }
    }));
    return tasks.filter((task) => task.status === "running" && task.agentState === "blocked");
  }

  async reply(id: number, text: string): Promise<WorkTask> {
    const task = await this.refresh(id);
    this.#requireControllable(task, "blocked");
    await this.herdr.reply(task.paneId ?? task.target!, text);
    this.store.setTaskRuntime(id, "working");
    this.store.setTaskNotificationState(id, "working");
    this.store.recordEvent("replied", `Human replied to task #${id}`, { text }, id);
    return this.store.getTask(id);
  }

  async sendKeys(id: number, keys: string[]): Promise<WorkTask> {
    const task = await this.refresh(id);
    this.#requireControllable(task, "blocked");
    await this.herdr.sendKeys(task.paneId ?? task.target!, keys);
    this.store.recordEvent("keys_sent", `Sent keys to task #${id}`, { keys }, id);
    return this.store.getTask(id);
  }

  async cancel(id: number): Promise<WorkTask> {
    const task = this.store.getTask(id);
    this.#requireControllable(task);
    this.store.requestTaskCancellation(id);
    try {
      await this.herdr.cancel(task.paneId ?? task.target!);
    } catch (error) {
      // The pane is already gone, so there is nothing left to stop — the requested end state
      // is the one we are about to record. Failing here would leave the operator with no way
      // to clear a task whose agent no longer exists, which is exactly when they need one.
      if (!isAgentGone(error)) throw error;
    }
    this.store.setTaskRuntime(id, "cancelled");
    const cancelled = this.store.setTaskStatus(id, "cancelled");
    this.store.setTaskNotificationState(id, "cancelled");
    this.store.recordEvent("cancelled", `Task #${id} cancelled by human`, {}, id);
    return cancelled;
  }

  detail(id: number): { task: WorkTask; events: WorkEvent[] } {
    return { task: this.store.getTask(id), events: this.store.eventsForTask(id, 8) };
  }

  #requireControllable(task: WorkTask, state?: string): void {
    if (task.status !== "running" || !task.target) throw new Error(`任务 #${task.id} 当前不可操作`);
    if (state && task.agentState !== state) throw new Error(`任务 #${task.id} 当前状态不是 ${state}`);
    if(state && task.cancelRequested) throw new Error(`任务 #${task.id} 已请求取消，不能继续输入`);
  }
}
