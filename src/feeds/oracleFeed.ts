import { EventEmitter } from 'node:events';

export type RoundBoundaryKind = 'START' | 'END';

export interface OraclePrint {
  provider: 'PYTH' | 'CHAINLINK' | 'PREDICT_ROUND_BOUNDARY';
  feedId: string;
  price: number;
  /** Official oracle publish timestamp in ms (used for strict deduplication) */
  oracleTsMs: number;
  localRecvMs: number;
  boundaryKind?: RoundBoundaryKind;
}

export interface OracleFeedEvents {
  print: [OraclePrint];
  error: [Error];
}

export interface OracleFeedAdapter extends EventEmitter<OracleFeedEvents> {
  readonly providerName: string;
  start(): void;
  stop(): void;
}

/**
 * Pyth Hermes SSE live oracle print stream (public, no API key required).
 * Emits ONLY when publish_time strictly advances.
 */
export class PythHermesOracleFeed
  extends EventEmitter<OracleFeedEvents>
  implements OracleFeedAdapter
{
  public readonly providerName = 'pyth-hermes';
  private readonly baseUrl: string;
  private readonly feedId: string;
  private abortController: AbortController | null = null;
  private lastPublishTimeSec = -1;
  private stopped = false;

  constructor(feedId: string, baseUrl = 'https://hermes.pyth.network') {
    super();
    this.feedId = feedId.startsWith('0x') ? feedId : `0x${feedId}`;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  public start(): void {
    this.stopped = false;
    void this.runLoop();
  }

  private async runLoop(): Promise<void> {
    let backoffMs = 1000;
    while (!this.stopped) {
      this.abortController = new AbortController();
      try {
        const url = `${this.baseUrl}/v2/updates/price/stream?ids[]=${encodeURIComponent(this.feedId)}`;
        const res = await fetch(url, {
          headers: { accept: 'text/event-stream' },
          signal: this.abortController.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Pyth Hermes SSE failed (${res.status})`);
        }
        backoffMs = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!this.stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const jsonText = line.slice(5).trim();
            if (!jsonText) continue;
            this.handleSseMessage(jsonText);
          }
        }
      } catch (err) {
        if (!this.stopped) {
          this.emit('error', err instanceof Error ? err : new Error(String(err)));
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    }
  }

  private handleSseMessage(jsonText: string): void {
    const localRecvMs = Date.now();
    let payload: {
      parsed?: Array<{
        id?: string;
        price?: { price: string; expo: number; publish_time: number };
      }>;
    };
    try {
      payload = JSON.parse(jsonText) as typeof payload;
    } catch {
      return;
    }
    const items = payload.parsed ?? [];
    for (const item of items) {
      const p = item.price;
      if (!p) continue;
      if (p.publish_time <= this.lastPublishTimeSec) continue;
      const numericPrice = Number(p.price) * Math.pow(10, p.expo);
      if (!Number.isFinite(numericPrice) || numericPrice <= 0) continue;

      this.lastPublishTimeSec = p.publish_time;
      this.emit('print', {
        provider: 'PYTH',
        feedId: item.id ?? this.feedId,
        price: numericPrice,
        oracleTsMs: p.publish_time * 1000,
        localRecvMs,
      });
    }
  }

  public stop(): void {
    this.stopped = true;
    this.abortController?.abort();
    this.abortController = null;
  }
}

/**
 * Fallback oracle feed that emits strictly on Predict.fun official round boundary prints
 * (`startPrice` at round open / `endPrice` at round close).
 * Guarantees zero fabricated oracle ticks when Chainlink Data Streams credentials are absent.
 */
export class PredictRoundBoundaryOracleFeed
  extends EventEmitter<OracleFeedEvents>
  implements OracleFeedAdapter
{
  public readonly providerName = 'predict-round-boundary';
  private readonly maxDedupEntries = 1024;
  private readonly seenBoundaries = new Set<string>();

  public start(): void {
    // Passive push adapter fed by PredictRest/WS round transitions
  }

  public stop(): void {
    // Nothing to close
  }

  /**
   * Emit a round boundary price print, deduplicating by `(feedId, boundaryKind, boundaryTsMs)`.
   * Allows START (s0) and END (endPrice) sharing the same boundary timestamp to be handled
   * independently without swallowing each other.
   */
  public pushRoundBoundaryPrice(
    feedId: string,
    price: number,
    boundaryTsMs: number,
    boundaryKind: RoundBoundaryKind = 'START',
  ): boolean {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(boundaryTsMs)) return false;
    const dedupKey = `${feedId}:${boundaryKind}:${boundaryTsMs}`;
    if (this.seenBoundaries.has(dedupKey)) return false;
    this.seenBoundaries.add(dedupKey);
    if (this.seenBoundaries.size > this.maxDedupEntries) {
      const oldest = this.seenBoundaries.values().next();
      if (!oldest.done) this.seenBoundaries.delete(oldest.value);
    }
    this.emit('print', {
      provider: 'PREDICT_ROUND_BOUNDARY',
      feedId,
      price,
      oracleTsMs: boundaryTsMs,
      localRecvMs: Date.now(),
      boundaryKind,
    });
    return true;
  }
}
