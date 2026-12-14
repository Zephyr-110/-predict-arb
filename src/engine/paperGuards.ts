export interface NonReentrantRunResult<T> {
  executed: boolean;
  value?: T;
}

export interface NonReentrantRunner<T> {
  run: () => Promise<NonReentrantRunResult<T>>;
  isRunning: () => boolean;
}

/**
 * Single-flight / non-reentrant async guard.
 * Overlapping invocations while an execution is still in-flight return immediately
 * with `{ executed: false }` instead of piling up concurrent network requests.
 */
export function createNonReentrantRunner<T>(fn: () => Promise<T>): NonReentrantRunner<T> {
  let inFlight = false;
  return {
    async run(): Promise<NonReentrantRunResult<T>> {
      if (inFlight) {
        return { executed: false };
      }
      inFlight = true;
      try {
        const value = await fn();
        return { executed: true, value };
      } finally {
        inFlight = false;
      }
    },
    isRunning(): boolean {
      return inFlight;
    },
  };
}

export interface LogSink {
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

interface ThrottleState {
  lastLogMs: number;
  suppressed: number;
}

const DEFAULT_LOG_SINK: LogSink = {
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

/**
 * Rate-limited warn/error logger keyed by category so high-frequency faults
 * (e.g. WS parse errors, disk write failures, stale feeds) remain visible without
 * flooding stdout/journald.
 */
export class RateLimitedLogger {
  private readonly intervalMs: number;
  private readonly sink: LogSink;
  private readonly now: () => number;
  private readonly state = new Map<string, ThrottleState>();

  constructor(options?: { intervalMs?: number; sink?: LogSink; now?: () => number }) {
    this.intervalMs = options?.intervalMs ?? 60_000;
    this.sink = options?.sink ?? DEFAULT_LOG_SINK;
    this.now = options?.now ?? (() => Date.now());
  }

  public warn(key: string, message: string, nowMs = this.now()): boolean {
    return this.emit('warn', key, message, nowMs);
  }

  public error(key: string, message: string, nowMs = this.now()): boolean {
    return this.emit('error', key, message, nowMs);
  }

  public reset(key: string): void {
    this.state.delete(key);
  }

  private emit(level: 'warn' | 'error', key: string, message: string, nowMs: number): boolean {
    const prev = this.state.get(key);
    if (!prev || nowMs - prev.lastLogMs >= this.intervalMs) {
      const suppressed = prev?.suppressed ?? 0;
      const suffix = suppressed > 0 ? ` (suppressed=${suppressed})` : '';
      this.sink[level](`${message}${suffix}`);
      this.state.set(key, { lastLogMs: nowMs, suppressed: 0 });
      return true;
    }
    prev.suppressed++;
    return false;
  }
}
