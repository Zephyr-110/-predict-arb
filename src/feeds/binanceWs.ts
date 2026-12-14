import { EventEmitter } from 'node:events';
import type { RuntimeConfig } from '../config/specV21.ts';
import { quantile } from '../math/stats.ts';

export interface BinanceSpotEvent {
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  eventTimeMs: number | null;
  localRecvMs: number;
  source: 'bookTicker' | 'aggTrade';
}

export interface BinancePerpEvent {
  symbol: string;
  price: number;
  bid: number;
  ask: number;
  eventTimeMs: number | null;
  localRecvMs: number;
}

export interface BinanceClockCalibration {
  /** serverTimeMs - localTimeMs */
  clockOffsetMs: number;
  medianRttMs: number;
  samples: number;
}

export interface BinanceFeedEvents {
  spot: [BinanceSpotEvent];
  perp: [BinancePerpEvent];
  reconnect: [{ stream: 'spot' | 'perp'; reason: 'watchdog' | 'close'; attempt: number }];
  error: [{ stream: 'spot' | 'perp'; error: Error }];
}

export interface WsLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (ev: any) => void): void;
  close(code?: number, reason?: string): void;
  send?(data: string): void;
}

export interface BinanceDualFeedOptions {
  /**
   * Paper trading MUST pass `false` so @aggTrade never refreshes spot liveness.
   * Preflight latency probe passes `true` to measure aggTrade eventTimeMs (`E`).
   */
  includeAggTrade?: boolean;
  /** Watchdog timeout for missing bookTicker ticks (default 15_000 ms). */
  stallTimeoutMs?: number;
  /** Watchdog polling interval (default 2_000 ms). */
  watchdogIntervalMs?: number;
  /** Initial reconnect backoff (default 1_000 ms). */
  reconnectBaseMs?: number;
  /** Injectable WebSocket factory for deterministic watchdog unit tests. */
  wsFactory?: (url: string) => WsLike;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

/**
 * Calibrate local clock against Binance Spot REST /api/v3/time (with retry on transient timeouts).
 */
export async function calibrateBinanceClock(
  spotRestUrl = 'https://api.binance.com',
  samples = 3,
): Promise<BinanceClockCalibration> {
  const offsets: number[] = [];
  const rtts: number[] = [];
  const url = `${spotRestUrl.replace(/\/+$/, '')}/api/v3/time`;

  for (let i = 0; i < samples; i++) {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const t0 = Date.now();
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        const t1 = Date.now();
        if (!res.ok) {
          throw new Error(`Binance /api/v3/time failed: ${res.status}`);
        }
        const json = (await res.json()) as { serverTime: number };
        const rtt = t1 - t0;
        const mid = (t0 + t1) / 2;
        offsets.push(json.serverTime - mid);
        rtts.push(rtt);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr && offsets.length === 0 && i === samples - 1) {
      throw lastErr;
    }
  }

  if (offsets.length === 0) {
    throw new Error('Binance /api/v3/time returned zero samples');
  }

  return {
    clockOffsetMs: quantile(offsets, 0.5),
    medianRttMs: quantile(rtts, 0.5),
    samples: offsets.length,
  };
}

/**
 * Dual Binance WebSocket Client with 15s stall watchdogs & strict single-stream reconnect guards:
 * - Spot stream (`bookTicker`, optionally `+ aggTrade` for preflight): ONLY source for S_t & sigma.
 * - Perp stream (`fstream` `bookTicker`): STRICTLY restricted to the 10bps perp/spot circuit breaker.
 */
export class BinanceDualFeed extends EventEmitter<BinanceFeedEvents> {
  private readonly symbolLower: string;
  private readonly spotWsBase: string;
  private readonly perpWsBase: string;
  private readonly includeAggTrade: boolean;
  private readonly stallTimeoutMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly wsFactory: (url: string) => WsLike;
  private readonly now: () => number;

  private spotWs: WsLike | null = null;
  private perpWs: WsLike | null = null;
  private spotGen = 0;
  private perpGen = 0;
  private spotReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private perpReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  private closedByUser = false;
  private spotReconnects = 0;
  private perpReconnects = 0;
  private spotConnectStartMs: number | null = null;
  private perpConnectStartMs: number | null = null;

  public lastSpotRecvMs: number | null = null;
  public lastSpotBookTickerRecvMs: number | null = null;
  public lastPerpRecvMs: number | null = null;
  public lastPerpPrice: number | null = null;

  constructor(
    config: Pick<RuntimeConfig, 'targetSymbol' | 'binanceSpotWsUrl' | 'binancePerpWsUrl'>,
    options?: BinanceDualFeedOptions,
  ) {
    super();
    this.symbolLower = config.targetSymbol.toLowerCase();
    this.spotWsBase = config.binanceSpotWsUrl;
    this.perpWsBase = config.binancePerpWsUrl;
    this.includeAggTrade = options?.includeAggTrade ?? false;
    this.stallTimeoutMs = options?.stallTimeoutMs ?? 15_000;
    this.watchdogIntervalMs = options?.watchdogIntervalMs ?? 2_000;
    this.reconnectBaseMs = options?.reconnectBaseMs ?? 1_000;
    this.wsFactory = options?.wsFactory ?? ((url) => new WebSocket(url));
    this.now = options?.now ?? (() => Date.now());
  }

  public getSpotWsUrl(): string {
    const streams = this.includeAggTrade
      ? `${this.symbolLower}@bookTicker/${this.symbolLower}@aggTrade`
      : `${this.symbolLower}@bookTicker`;
    return `${this.spotWsBase}?streams=${streams}`;
  }

  public getPerpWsUrl(): string {
    const base = this.perpWsBase.replace(/\/+$/, '');
    return `${base}/${this.symbolLower}@bookTicker`;
  }

  public connect(): void {
    this.closedByUser = false;
    this.openSpot();
    this.openPerp();
    this.startWatchdog();
  }

  private startWatchdog(): void {
    if (this.watchdogTimer !== null) return;
    this.watchdogTimer = setInterval(() => {
      this.checkWatchdog();
    }, this.watchdogIntervalMs);
  }

  /**
   * Exposed for deterministic testing and periodic interval checks.
   * Closes stalled sockets (>15s without bookTicker) and triggers a single clean reconnect.
   */
  public checkWatchdog(): void {
    if (this.closedByUser) return;
    const nowMs = this.now();

    if (this.spotWs !== null && this.spotReconnectTimer === null) {
      const refMs = Math.max(this.lastSpotBookTickerRecvMs ?? 0, this.spotConnectStartMs ?? 0);
      if (refMs > 0 && nowMs - refMs > this.stallTimeoutMs) {
        this.forceReconnectStream('spot', 'watchdog');
      }
    }

    if (this.perpWs !== null && this.perpReconnectTimer === null) {
      const refMs = Math.max(this.lastPerpRecvMs ?? 0, this.perpConnectStartMs ?? 0);
      if (refMs > 0 && nowMs - refMs > this.stallTimeoutMs) {
        this.forceReconnectStream('perp', 'watchdog');
      }
    }
  }

  private forceReconnectStream(stream: 'spot' | 'perp', reason: 'watchdog' | 'close'): void {
    if (this.closedByUser) return;
    if (stream === 'spot') {
      if (this.spotReconnectTimer !== null) return;
      const old = this.spotWs;
      this.spotGen++;
      this.spotWs = null;
      try {
        old?.close(4000, 'watchdog timeout');
      } catch {
        // ignore close error
      }
      const attempt = ++this.spotReconnects;
      const delay = Math.min(30_000, this.reconnectBaseMs * Math.pow(2, Math.min(attempt - 1, 5)));
      this.emit('reconnect', { stream: 'spot', reason, attempt });
      this.spotReconnectTimer = setTimeout(() => {
        this.spotReconnectTimer = null;
        this.openSpot();
      }, delay);
    } else {
      if (this.perpReconnectTimer !== null) return;
      const old = this.perpWs;
      this.perpGen++;
      this.perpWs = null;
      try {
        old?.close(4000, 'watchdog timeout');
      } catch {
        // ignore close error
      }
      const attempt = ++this.perpReconnects;
      const delay = Math.min(30_000, this.reconnectBaseMs * Math.pow(2, Math.min(attempt - 1, 5)));
      this.emit('reconnect', { stream: 'perp', reason, attempt });
      this.perpReconnectTimer = setTimeout(() => {
        this.perpReconnectTimer = null;
        this.openPerp();
      }, delay);
    }
  }

  private openSpot(): void {
    if (this.closedByUser || this.spotWs !== null) return;
    const gen = ++this.spotGen;
    this.spotConnectStartMs = this.now();
    const ws = this.wsFactory(this.getSpotWsUrl());
    this.spotWs = ws;

    ws.addEventListener('open', () => {
      if (gen !== this.spotGen) return;
      this.spotReconnects = 0;
      this.spotConnectStartMs = this.now();
    });

    ws.addEventListener('message', (ev) => {
      if (gen !== this.spotGen) return;
      try {
        const localRecvMs = this.now();
        let parsed: { stream?: string; data?: Record<string, unknown> };
        try {
          parsed = JSON.parse(String(ev.data)) as {
            stream?: string;
            data?: Record<string, unknown>;
          };
        } catch {
          return;
        }

        const stream = parsed.stream ?? '';
        const d = parsed.data ?? (parsed as unknown as Record<string, unknown>);

        if (stream.endsWith('@bookTicker') || ('b' in d && 'a' in d && !('p' in d))) {
          const bid = Number(d.b);
          const ask = Number(d.a);
          if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0) {
            this.lastSpotBookTickerRecvMs = localRecvMs;
            this.lastSpotRecvMs = localRecvMs;
            this.emit('spot', {
              symbol: this.symbolLower.toUpperCase(),
              price: (bid + ask) / 2,
              bid,
              ask,
              eventTimeMs: typeof d.E === 'number' ? d.E : null,
              localRecvMs,
              source: 'bookTicker',
            });
          }
        } else if (this.includeAggTrade && (stream.endsWith('@aggTrade') || d.e === 'aggTrade')) {
          // NOTE: aggTrade does NOT update lastSpotBookTickerRecvMs / lastSpotRecvMs liveness!
          const price = Number(d.p);
          const eventTimeMs = Number(d.E ?? d.T);
          if (Number.isFinite(price) && price > 0) {
            this.emit('spot', {
              symbol: this.symbolLower.toUpperCase(),
              price,
              eventTimeMs: Number.isFinite(eventTimeMs) ? eventTimeMs : null,
              localRecvMs,
              source: 'aggTrade',
            });
          }
        }
      } catch (err) {
        this.emit('error', {
          stream: 'spot',
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    });

    ws.addEventListener('error', () => {
      if (gen !== this.spotGen) return;
      this.emit('error', { stream: 'spot', error: new Error('Binance Spot WS error') });
    });

    ws.addEventListener('close', () => {
      if (gen !== this.spotGen) return;
      this.spotWs = null;
      if (!this.closedByUser) {
        this.forceReconnectStream('spot', 'close');
      }
    });
  }

  private openPerp(): void {
    if (this.closedByUser || this.perpWs !== null) return;
    const gen = ++this.perpGen;
    this.perpConnectStartMs = this.now();
    const ws = this.wsFactory(this.getPerpWsUrl());
    this.perpWs = ws;

    ws.addEventListener('open', () => {
      if (gen !== this.perpGen) return;
      this.perpReconnects = 0;
      this.perpConnectStartMs = this.now();
    });

    ws.addEventListener('message', (ev) => {
      if (gen !== this.perpGen) return;
      try {
        const localRecvMs = this.now();
        let d: Record<string, unknown>;
        try {
          d = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const bid = Number(d.b);
        const ask = Number(d.a);
        if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0) {
          const price = (bid + ask) / 2;
          this.lastPerpRecvMs = localRecvMs;
          this.lastPerpPrice = price;
          const eventTimeMs = Number(d.E ?? d.T);
          this.emit('perp', {
            symbol: this.symbolLower.toUpperCase(),
            price,
            bid,
            ask,
            eventTimeMs: Number.isFinite(eventTimeMs) ? eventTimeMs : null,
            localRecvMs,
          });
        }
      } catch (err) {
        this.emit('error', {
          stream: 'perp',
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    });

    ws.addEventListener('error', () => {
      if (gen !== this.perpGen) return;
      this.emit('error', { stream: 'perp', error: new Error('Binance Perp WS error') });
    });

    ws.addEventListener('close', () => {
      if (gen !== this.perpGen) return;
      this.perpWs = null;
      if (!this.closedByUser) {
        this.forceReconnectStream('perp', 'close');
      }
    });
  }

  public close(): void {
    this.closedByUser = true;
    this.spotGen++;
    this.perpGen++;
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.spotReconnectTimer !== null) {
      clearTimeout(this.spotReconnectTimer);
      this.spotReconnectTimer = null;
    }
    if (this.perpReconnectTimer !== null) {
      clearTimeout(this.perpReconnectTimer);
      this.perpReconnectTimer = null;
    }
    try {
      this.spotWs?.close(1000, 'shutdown');
    } catch {
      // ignore
    }
    try {
      this.perpWs?.close(1000, 'shutdown');
    } catch {
      // ignore
    }
    this.spotWs = null;
    this.perpWs = null;
  }
}
