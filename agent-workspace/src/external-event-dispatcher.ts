import type { ExternalEventNotify, ExternalEventHandler, ExternalEventHandlerOutcome } from './external-event-handlers.ts';
import { ExternalEventError, type ExternalEvent, type ExternalEventStore } from './external-events.ts';

/**
 * 外部事件调度器。
 *
 * 与 GoalScheduler 一样使用可 unref 的定时器；不同点在于：
 * - 每条事件有租约，处理中崩溃不会留下“永远 processing”；
 * - 可重试错误回到 verified 并退避，可能已产生外部副作用的错误落到 unknown；
 * - 没有处理器的事件直接 failed，不猜测应该执行什么。
 */
export interface ExternalEventDispatcherStatus {
  running: boolean;
  lastTickAt: string | null;
  lastError: string | null;
  ticks: number;
  claimed: number;
  handled: number;
  failed: number;
  unknown: number;
  retried: number;
  recovered: number;
}

export interface ExternalEventDispatcherOptions {
  store: ExternalEventStore;
  handlers: readonly ExternalEventHandler[];
  notify: ExternalEventNotify;
  intervalMs?: number;
  batchSize?: number;
  maxBackoffMs?: number;
  logger?: (line: string) => void;
  now?: () => number;
}

export class ExternalEventDispatcher {
  readonly #store: ExternalEventStore;
  readonly #handlers: readonly ExternalEventHandler[];
  readonly #notify: ExternalEventNotify;
  readonly #intervalMs: number;
  readonly #batchSize: number;
  readonly #maxBackoffMs: number;
  readonly #logger: (line: string) => void;
  readonly #now: () => number;
  readonly #stats = { ticks: 0, claimed: 0, handled: 0, failed: 0, unknown: 0, retried: 0, recovered: 0 };
  #timer?: NodeJS.Timeout;
  #stopped = true;
  #tickPromise?: Promise<void>;
  #lastTickAt: number | null = null;
  #lastError: string | null = null;

  constructor(options: ExternalEventDispatcherOptions) {
    this.#store = options.store;
    this.#handlers = [...options.handlers];
    this.#notify = options.notify;
    this.#intervalMs = clamp(options.intervalMs ?? 1_000, 200, 60_000);
    this.#batchSize = clamp(options.batchSize ?? 5, 1, 20);
    this.#maxBackoffMs = clamp(options.maxBackoffMs ?? 60_000, 1_000, 3_600_000);
    this.#logger = options.logger ?? (line => console.warn(line));
    this.#now = options.now ?? (() => Date.now());
  }

  start(): void {
    if (this.#timer) return;
    this.#stopped = false;
    this.#timer = setInterval(() => { void this.tick(); }, this.#intervalMs);
    this.#timer.unref();
    void this.tick();
  }

  /** 等待当前这一批处理完，再关闭库；不会中途丢弃已经领取的事件。 */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#tickPromise?.catch(() => { /* 单次失败已在 tick 内记录 */ });
  }

  /** 定时器使用；停止后不再自动推进。 */
  async tick(): Promise<void> {
    if (this.#stopped) return;
    return this.#scheduleTick(false);
  }

  /** 手动推进一批，不依赖定时器；测试和运维排查使用。 */
  async runOnce(): Promise<void> {
    return this.#scheduleTick(true);
  }

  #scheduleTick(force: boolean): Promise<void> {
    if (this.#tickPromise) return this.#tickPromise;
    this.#tickPromise = this.#runTick(force)
      .catch(error => {
        this.#lastError = errorText(error);
        this.#logger(`外部事件批次失败：${this.#lastError}`);
      })
      .finally(() => { this.#tickPromise = undefined; });
    return this.#tickPromise;
  }

  status(): ExternalEventDispatcherStatus {
    return {
      running: !this.#stopped,
      lastTickAt: this.#lastTickAt === null ? null : new Date(this.#lastTickAt).toISOString(),
      lastError: this.#lastError,
      ...this.#stats,
    };
  }

  #handler(eventType: string, source: string): ExternalEventHandler | undefined {
    return this.#handlers.find(handler => handler.eventType === eventType && handler.source === source)
      ?? this.#handlers.find(handler => handler.eventType === eventType && handler.source === undefined);
  }

  async #runTick(force: boolean): Promise<void> {
    this.#stats.ticks += 1;
    this.#lastTickAt = this.#now();
    try {
      const recovered = this.#store.recoverExpired(
        (eventType, source) => this.#handler(eventType, source)?.retrySafe === true,
        this.#now(),
      );
      if (recovered.retried > 0 || recovered.unknown > 0) {
        this.#stats.recovered += recovered.retried + recovered.unknown;
        this.#logger(`外部事件恢复：重新排队 ${recovered.retried} 条，转 unknown ${recovered.unknown} 条`);
      }
    } catch (error) {
      this.#lastError = errorText(error);
      this.#logger(`外部事件租约恢复失败：${this.#lastError}`);
    }

    for (let index = 0; index < this.#batchSize; index += 1) {
      if (!force && this.#stopped) break;
      let claim;
      try {
        claim = this.#store.claimNext(this.#now());
      } catch (error) {
        this.#lastError = errorText(error);
        this.#logger(`外部事件领取失败：${this.#lastError}`);
        break;
      }
      if (!claim) break;
      this.#stats.claimed += 1;
      await this.#process(claim.event, claim.token, claim.attempt);
    }
  }

  async #process(claimed: ExternalEvent, token: string, attempt: number): Promise<void> {
    const { id, eventType, source, maxAttempts } = claimed;
    const handler = this.#handler(eventType, source);
    if (!handler) {
      this.#finish(id, token, {
        state: 'failed',
        errorClass: 'unknown_event_type',
        lastError: `没有注册 ${eventType} 的处理器`,
        summary: '未知事件类型',
      });
      return;
    }

    let event: ExternalEvent | undefined;
    try {
      // 处理前再核对一次租约；租约已被别的进程接管时不能再执行外部副作用。
      if (!this.#store.setEventHandler(id, token, handler.name)) {
        this.#logger(`外部事件 ${id} 的租约在处理器执行前已失效，跳过本次处理`);
        return;
      }
      event = this.#store.getEvent(id);
    } catch (error) {
      // 读库失败不等于处理器失败；保留 processing，让租约恢复逻辑按处理器声明处理。
      this.#lastError = errorText(error);
      this.#logger(`外部事件 ${id} 的执行前核对失败：${this.#lastError}`);
      return;
    }
    if (!event) {
      this.#finish(id, token, { state: 'failed', errorClass: 'missing_event', lastError: '领取后事件不可读' });
      return;
    }

    let outcome: ExternalEventHandlerOutcome | undefined;
    try {
      outcome = await handler.handle(event, { store: this.#store, notify: this.#notify });
    } catch (error) {
      outcome = this.#failureOutcome(id, token, attempt, maxAttempts, error);
    }
    if (outcome) this.#finish(id, token, outcome);
  }

  #failureOutcome(
    id: string,
    token: string,
    attempt: number,
    maxAttempts: number,
    error: unknown,
  ): ExternalEventHandlerOutcome | undefined {
    if (!(error instanceof ExternalEventError)) {
      // 普通异常不分类：可能已经产生了外部副作用，不能自动重试。
      return { state: 'unknown', errorClass: 'unclassified', lastError: errorText(error) };
    }
    if (error.kind === 'permanent') {
      return { state: 'failed', errorClass: error.errorClass, lastError: error.message };
    }
    if (error.kind === 'unknown') {
      return { state: 'unknown', errorClass: error.errorClass, lastError: error.message };
    }
    if (attempt >= maxAttempts) {
      return { state: 'failed', errorClass: 'retries_exhausted', lastError: error.message };
    }
    const delay = this.#backoff(attempt);
    let retried = false;
    try {
      retried = this.#store.retry(id, token, {
        nextAt: this.#now() + delay,
        errorClass: error.errorClass,
        lastError: error.message,
      });
    } catch (retryError) {
      this.#lastError = errorText(retryError);
      this.#logger(`外部事件重排失败：${this.#lastError}`);
      return { state: 'unknown', errorClass: error.errorClass, lastError: error.message };
    }
    if (!retried) {
      this.#logger(`外部事件 ${id} 的重试租约已失效，未覆盖结果`);
      return undefined;
    }
    this.#stats.retried += 1;
    return undefined;
  }

  #finish(id: string, token: string, outcome: ExternalEventHandlerOutcome): void {
    let changed = false;
    try {
      changed = this.#store.complete(id, token, outcome);
    } catch (error) {
      this.#lastError = errorText(error);
      this.#logger(`外部事件结果写入失败：${this.#lastError}`);
      return;
    }
    if (!changed) {
      this.#logger(`外部事件 ${id} 的租约已失效，结果未覆盖`);
      return;
    }
    if (outcome.state === 'handled') this.#stats.handled += 1;
    else if (outcome.state === 'failed') this.#stats.failed += 1;
    else this.#stats.unknown += 1;
  }

  #backoff(attempt: number): number {
    return Math.min(this.#maxBackoffMs, 1_000 * 2 ** Math.min(Math.max(0, attempt - 1), 10));
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(Number.isFinite(value) ? value : min)));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
