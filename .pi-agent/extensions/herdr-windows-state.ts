import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

const enabled = process.env.HERDR_ENV === "1";
const paneId = process.env.HERDR_PANE_ID;
const herdrBin = process.env.HERDR_BIN_PATH;
const agentDir = process.env.PI_CODING_AGENT_DIR;
const source = "work-pi:pi-windows";
const logPath = agentDir ? join(agentDir, "tmp", "herdr-windows-state.log") : undefined;
let sequence = Date.now() * 1000;

type State = "idle" | "working" | "blocked";

function log(message: string): void {
  if (!logPath) return;
  void appendFile(logPath, `${new Date().toISOString()} ${message}\n`, "utf8").catch(() => {});
}

function report(state: State, message?: string): void {
  if (!enabled || !paneId || !herdrBin) return;

  sequence += 1;
  const args = [
    "pane",
    "report-agent",
    paneId,
    "--source",
    source,
    "--agent",
    "pi",
    "--state",
    state,
    "--seq",
    String(sequence),
  ];
  if (message) args.push("--message", message);

  execFile(herdrBin, args, { windowsHide: true }, (error, stdout, stderr) => {
    if (error) {
      log(`state=${state} error=${error.message} stderr=${stderr.trim()}`);
      return;
    }
    log(`state=${state} ok=${stdout.trim() || "true"}`);
  });
}

function reportSession(ctx: any, startSource?: string): Promise<void> {
  if (!enabled || !paneId || !herdrBin) return Promise.resolve();

  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const sessionPath = ctx?.sessionManager?.getSessionFile?.();
  sequence += 1;
  const args = [
    "pane",
    "report-agent-session",
    paneId,
    "--source",
    source,
    "--agent",
    "pi",
    "--seq",
    String(sequence),
  ];
  if (typeof sessionId === "string" && sessionId) {
    args.push("--agent-session-id", sessionId);
  } else if (typeof sessionPath === "string" && sessionPath) {
    args.push("--agent-session-path", sessionPath);
  }
  if (startSource) args.push("--session-start-source", startSource);

  return new Promise((resolve) => {
    execFile(herdrBin, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        log(`session error=${error.message} stderr=${stderr.trim()}`);
      } else {
        log(`session ok=${stdout.trim() || "true"}`);
      }
      resolve();
    });
  });
}

export default function (pi: any) {
  if (!enabled || !paneId || !herdrBin) return;

  let active = false;
  let blocked = 0;
  let blockedMessage: string | undefined;

  const publish = () => {
    if (blocked > 0) report("blocked", blockedMessage);
    else report(active ? "working" : "idle");
  };

  pi.on("session_start", async (event: any, ctx: any) => {
    if (ctx?.mode !== "tui") return;
    active = ctx?.isIdle?.() === false;
    await reportSession(ctx, event?.reason);
    publish();
  });

  pi.on("agent_start", (_event: unknown, ctx: any) => {
    active = true;
    void reportSession(ctx);
    publish();
  });

  pi.on("agent_settled", (_event: unknown, ctx: any) => {
    if (ctx?.isIdle?.() !== true) return;
    active = false;
    publish();
  });

  pi.events.on("herdr:blocked", (data: any) => {
    if (data?.active) {
      blocked += 1;
      blockedMessage = data?.label;
    } else {
      blocked = Math.max(0, blocked - 1);
      if (blocked === 0) blockedMessage = undefined;
    }
    publish();
  });
}
