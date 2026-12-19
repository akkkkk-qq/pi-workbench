/**
 * Delete-approval requests raised by the workspace delete guard.
 *
 * One request is one question with exactly one answer. Everything here is
 * process-local on purpose: a restart must never turn a leftover button into an
 * execution grant, so no request outlives the process that raised it.
 *
 * The approval content is fixed at creation (`command`, `paths`, `cwd`), and
 * `answer` accepts only the exact request it was raised for. A later command or
 * path set is a different draft and therefore a different request, so an old
 * approval can never be replayed onto new work.
 */
import { createHash, randomBytes } from "node:crypto";

/**
 * Process-global handshake the openpi delete guard reads before falling back to
 * its local dialog. Versioned so a future shape cannot be misread as this one.
 */
export const DELETE_APPROVAL_PROVIDER_KEY = "__workPiDeleteApprovalProvider__";
export const DELETE_APPROVAL_PROVIDER_VERSION = 1;

export type DeleteApprovalAnswer = "approve" | "reject";
export type DeleteApprovalState =
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled"
  | "expired";
/** Why a request stopped waiting. Only `telegram` can flip it to approved. */
export type DeleteApprovalDecisionSource = "telegram" | "timeout" | "cancelled";

export interface DeleteApprovalOrigin {
  readonly chatId: number;
  readonly threadId?: number;
}

export interface DeleteApprovalDraft {
  /** The exact command that would delete protected paths. */
  readonly command: string;
  /** Protected paths, verbatim, in the order the guard reported them. */
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly toolCallId: string;
  readonly sessionId: string;
  /** Human-readable origin of the request (agent/pane) for the card. */
  readonly requester: string;
  readonly origin: DeleteApprovalOrigin;
}

export interface DeleteApprovalRequest extends DeleteApprovalDraft {
  readonly requestId: string;
  readonly instanceId: string;
  readonly generation: string;
  /** Hash over command/cwd/paths: proves an approval matches this exact action. */
  readonly fingerprint: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly state: DeleteApprovalState;
  readonly decisionSource?: DeleteApprovalDecisionSource;
  readonly decidedAt?: number;
}

export interface DeleteApprovalOutcome {
  readonly requestId: string;
  readonly state: DeleteApprovalState;
  /** True only for an explicit approval of this exact request. */
  readonly approved: boolean;
  readonly decisionSource?: DeleteApprovalDecisionSource;
  readonly decidedAt?: number;
}

export interface DeleteApprovalAnswerInput {
  readonly requestId: string;
  readonly answer: DeleteApprovalAnswer;
  /** Chat the answer came from; must match the request's origin chat. */
  readonly chatId: number;
  /** Topic the answer came from, when the bridge exposes it. */
  readonly threadId?: number;
  /** Instance answering; a mismatch means the button is not ours. */
  readonly instanceId?: string;
  readonly generation?: string;
}

export type DeleteApprovalRejectionReason =
  | "unknown-request"
  | "instance-mismatch"
  | "generation-mismatch"
  | "already-settled"
  | "expired"
  | "origin-mismatch";

export interface DeleteApprovalAnswerResult {
  /** True only when this call ended a pending request. */
  readonly settled: boolean;
  readonly state: DeleteApprovalState;
  readonly reason?: DeleteApprovalRejectionReason;
}

export interface DeleteApprovalTicket {
  readonly request: DeleteApprovalRequest;
  /** Resolves once, with the first valid answer or with the terminal state. */
  readonly settled: Promise<DeleteApprovalOutcome>;
}

export interface DeleteApprovalStoreOptions {
  /** How long a request stays answerable. Never defaults to approval. */
  readonly timeoutMs: number;
  readonly now?: () => number;
  readonly instanceId?: string;
  readonly generation?: string;
  readonly newRequestId?: () => string;
  /** Best-effort notification after the state is final. Must not throw. */
  readonly onSettled?: (request: DeleteApprovalRequest, outcome: DeleteApprovalOutcome) => void;
  /** Best-effort logging. Must never replace or mask the original error. */
  readonly onLog?: (message: string, error?: unknown) => void;
  /** Timer injection so tests drive expiry deterministically. */
  readonly armTimeout?: (callback: () => void, ms: number) => () => void;
}

const defaultArmTimeout = (callback: () => void, ms: number): (() => void) => {
  const timer = setTimeout(callback, ms);
  // A pending approval must never hold the process open on its own.
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** 72 bits of randomness: compact enough for callback_data, not guessable. */
function defaultRequestId(): string {
  return randomBytes(9).toString("base64url");
}

function fingerprintOf(draft: {
  command: string;
  cwd: string;
  paths: readonly string[];
}): string {
  const hash = createHash("sha256");
  hash.update(draft.command);
  hash.update("\u0000");
  hash.update(draft.cwd);
  for (const path of draft.paths) {
    hash.update("\u0000");
    hash.update(path);
  }
  return hash.digest("hex");
}

function freezeRequest(
  draft: DeleteApprovalDraft,
  fields: {
    requestId: string;
    instanceId: string;
    generation: string;
    createdAt: number;
    expiresAt: number;
  },
): DeleteApprovalRequest {
  return Object.freeze({
    ...draft,
    // Copy and freeze: the approved content cannot drift after review.
    paths: Object.freeze([...draft.paths]),
    origin: Object.freeze({ ...draft.origin }),
    fingerprint: fingerprintOf(draft),
    state: "pending" as DeleteApprovalState,
    ...fields,
  });
}

/**
 * Process-local registry of pending delete approvals.
 *
 * `answer` is the only way in, and it validates ownership, generation, expiry
 * and origin before flipping anything. Validation and the state flip happen in
 * one synchronous block, so two concurrent answers cannot both win.
 */
export class DeleteApprovalStore {
  readonly #options: DeleteApprovalStoreOptions;
  readonly #now: () => number;
  readonly #newRequestId: () => string;
  readonly #armTimeout: (callback: () => void, ms: number) => () => void;
  readonly #requests = new Map<string, DeleteApprovalRequest>();
  readonly #settlers = new Map<string, (outcome: DeleteApprovalOutcome) => void>();
  readonly #disarm = new Map<string, () => void>();
  #closed = false;

  readonly instanceId: string;
  readonly generation: string;

  constructor(options: DeleteApprovalStoreOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#newRequestId = options.newRequestId ?? defaultRequestId;
    this.#armTimeout = options.armTimeout ?? defaultArmTimeout;
    this.instanceId = options.instanceId ?? randomBytes(6).toString("base64url");
    this.generation = options.generation ?? randomBytes(6).toString("base64url");
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Raises a request. Returns undefined once the store is closed. */
  create(draft: DeleteApprovalDraft): DeleteApprovalTicket | undefined {
    if (this.#closed) return undefined;
    const createdAt = this.#now();
    const request = freezeRequest(draft, {
      requestId: this.#newRequestId(),
      instanceId: this.instanceId,
      generation: this.generation,
      createdAt,
      expiresAt: createdAt + this.#options.timeoutMs,
    });
    this.#requests.set(request.requestId, request);
    const settled = new Promise<DeleteApprovalOutcome>((resolve) => {
      this.#settlers.set(request.requestId, resolve);
    });
    this.#disarm.set(
      request.requestId,
      this.#armTimeout(() => {
        this.#settle(request.requestId, "expired", "timeout");
      }, this.#options.timeoutMs),
    );
    return { request, settled };
  }

  get(requestId: string): DeleteApprovalRequest | undefined {
    return this.#requests.get(requestId);
  }

  /** Pending requests, newest first. Used by the section view. */
  pending(): readonly DeleteApprovalRequest[] {
    return [...this.#requests.values()]
      .filter((request) => request.state === "pending")
      .sort((left, right) => right.createdAt - left.createdAt);
  }

  /**
   * Applies one answer. Rejects anything that is not this exact request, from
   * this instance and generation, in the chat that was asked, before the
   * deadline. Every rejection leaves the request pending (or already settled)
   * and never grants execution.
   */
  answer(input: DeleteApprovalAnswerInput): DeleteApprovalAnswerResult {
    const request = this.#requests.get(input.requestId);
    if (!request) {
      return { settled: false, state: "expired", reason: "unknown-request" };
    }
    if (input.instanceId !== undefined && input.instanceId !== request.instanceId) {
      return { settled: false, state: request.state, reason: "instance-mismatch" };
    }
    if (input.generation !== undefined && input.generation !== request.generation) {
      return { settled: false, state: request.state, reason: "generation-mismatch" };
    }
    if (request.state !== "pending") {
      return { settled: false, state: request.state, reason: "already-settled" };
    }
    if (input.chatId !== request.origin.chatId) {
      return { settled: false, state: request.state, reason: "origin-mismatch" };
    }
    if (
      input.threadId !== undefined &&
      request.origin.threadId !== undefined &&
      input.threadId !== request.origin.threadId
    ) {
      return { settled: false, state: request.state, reason: "origin-mismatch" };
    }
    if (this.#now() >= request.expiresAt) {
      this.#settle(request.requestId, "expired", "timeout");
      return { settled: false, state: "expired", reason: "expired" };
    }
    const state = input.answer === "approve" ? "approved" : "rejected";
    this.#settle(request.requestId, state, "telegram");
    return { settled: true, state };
  }

  /** Ends one request without an approval (tool cancelled, session closing). */
  cancel(requestId: string): DeleteApprovalAnswerResult {
    const request = this.#requests.get(requestId);
    if (!request) {
      return { settled: false, state: "expired", reason: "unknown-request" };
    }
    if (request.state !== "pending") {
      return { settled: false, state: request.state, reason: "already-settled" };
    }
    this.#settle(requestId, "cancelled", "cancelled");
    return { settled: true, state: "cancelled" };
  }

  /**
   * Ends every pending request and refuses new ones. Idempotent: a second call
   * is a no-op, and one failing cleanup step cannot leave the rest pending.
   */
  close(): void {
    this.#closed = true;
    for (const requestId of [...this.#requests.keys()]) {
      if (this.#requests.get(requestId)?.state === "pending") {
        try {
          this.#settle(requestId, "cancelled", "cancelled");
        } catch (error) {
          // Cleanup continues: a reporting failure must not strand a request
          // that is still answerable, and must not mask the caller's error.
          this.#log("delete-approval: releasing a pending request failed", error);
        }
      }
    }
  }

  /** State flip plus resolution. Synchronous: the first caller always wins. */
  #settle(
    requestId: string,
    state: DeleteApprovalState,
    decisionSource: DeleteApprovalDecisionSource,
  ): void {
    const request = this.#requests.get(requestId);
    if (!request || request.state !== "pending") return;
    const decidedAt = this.#now();
    const decided = Object.freeze({
      ...request,
      state,
      decisionSource,
      decidedAt,
    }) as DeleteApprovalRequest;
    this.#requests.set(requestId, decided);
    const disarm = this.#disarm.get(requestId);
    this.#disarm.delete(requestId);
    try {
      disarm?.();
    } catch (error) {
      this.#log("delete-approval: clearing the deadline failed", error);
    }
    const settle = this.#settlers.get(requestId);
    this.#settlers.delete(requestId);
    const outcome: DeleteApprovalOutcome = Object.freeze({
      requestId,
      state,
      approved: state === "approved",
      decisionSource,
      decidedAt,
    });
    try {
      this.#options.onSettled?.(decided, outcome);
    } catch (error) {
      // The decision is already final; a notification failure cannot change it.
      this.#log("delete-approval: settled notification failed", error);
    }
    try {
      settle?.(outcome);
    } catch (error) {
      this.#log("delete-approval: resolving the waiter failed", error);
    }
  }

  #log(message: string, error?: unknown): void {
    try {
      this.#options.onLog?.(message, error);
    } catch {
      // Logging is never allowed to break the caller or hide the cause.
    }
  }
}
