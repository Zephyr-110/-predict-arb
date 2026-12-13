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
  error: [{ stream: 'spot' | 'perp'; error: Error }];
}

/**
 * Calibrate local clock against Binance Spot REST /api/v3/time.
 */
export async function calibrateBinanceClock(
  spotRestUrl = 'https://api.binance.com',
  samples = 3,
): Promise<BinanceClockCalibration> {
  const offsets: number[] = [];
  const rtts: number[] = [];
  const url = `${spotRestUrl.replace(/\/+$/, '')}/api/v3/time`;

  for (let i = 0; i < samples; i++) {
    const t0 = Date.now();
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const t1 = Date.now();
    if (!res.ok) {
      throw new Error(`Binance /api/v3/time failed: ${res.status}`);
    }
    const json = (await res.json()) as { serverTime: number };
    const rtt = t1 - t0;
    const mid = (t0 + t1) / 2;
    offsets.push(json.serverTime - mid);
    rtts.push(rtt);
  }

  return {
    clockOffsetMs: quantile(offsets, 0.5),
    medianRttMs: quantile(rtts, 0.5),
    samples: offsets.length,
  };
}

/**
 * Dual Binance WebSocket Client:
 * - Spot stream (`bookTicker` + `aggTrade`): ONLY source for S_t and realized volatility sigma.
 * - Perp stream (`fstream` `bookTicker`): STRICTLY restricted to the 10bps perp/spot circuit breaker.
 */
export class BinanceDualFeed extends EventEmitter<BinanceFeedEvents> {
  private readonly symbolLower: string;
  private readonly spotWsBase: string;
  private readonly perpWsBase: string;
  private spotWs: WebSocket | null = null;
  private perpWs: WebSocket | null = null;
  private closedByUser = false;
  private spotReconnects = 0;
  private perpReconnects = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];

  public lastSpotRecvMs: number | null = null;
  public lastPerpRecvMs: number | null = null;
  public lastPerpPrice: number | null = null;

  constructor(
    config: Pick<RuntimeConfig, 'targetSymbol' | 'binanceSpotWsUrl' | 'binancePerpWsUrl'>,
  ) {
    super();
    this.symbolLower = config.targetSymbol.toLowerCase();
    this.spotWsBase = config.binanceSpotWsUrl;
    this.perpWsBase = config.binancePerpWsUrl;
  }

  public connect(): void {
    this.closedByUser = false;
    this.openSpot();
    this.openPerp();
  }

  private openSpot(): void {
    if (this.closedByUser) return;
    const url = `${this.spotWsBase}?streams=${this.symbolLower}@bookTicker/${this.symbolLower}@aggTrade`;
    const ws = new WebSocket(url);
    this.spotWs = ws;

    ws.addEventListener('open', () => {
      this.spotReconnects = 0;
    });

    ws.addEventListener('message', (ev) => {
      const localRecvMs = Date.now();
      this.lastSpotRecvMs = localRecvMs;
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
      } else if (stream.endsWith('@aggTrade') || d.e === 'aggTrade') {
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
    });

    ws.addEventListener('error', () => {
      this.emit('error', { stream: 'spot', error: new Error('Binance Spot WS error') });
    });

    ws.addEventListener('close', () => {
      if (!this.closedByUser) {
        const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.spotReconnects++, 5)));
        const t = setTimeout(() => this.openSpot(), delay);
        this.timers.push(t);
      }
    });
  }

  private openPerp(): void {
    if (this.closedByUser) return;
    const base = this.perpWsBase.replace(/\/+$/, '');
    const url = `${base}/${this.symbolLower}@bookTicker`;
    const ws = new WebSocket(url);
    this.perpWs = ws;

    ws.addEventListener('open', () => {
      this.perpReconnects = 0;
    });

    ws.addEventListener('message', (ev) => {
      const localRecvMs = Date.now();
      this.lastPerpRecvMs = localRecvMs;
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
    });

    ws.addEventListener('error', () => {
      this.emit('error', { stream: 'perp', error: new Error('Binance Perp WS error') });
    });

    ws.addEventListener('close', () => {
      if (!this.closedByUser) {
        const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.perpReconnects++, 5)));
        const t = setTimeout(() => this.openPerp(), delay);
        this.timers.push(t);
      }
    });
  }

  public close(): void {
    this.closedByUser = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.spotWs?.close(1000, 'shutdown');
    this.perpWs?.close(1000, 'shutdown');
    this.spotWs = null;
    this.perpWs = null;
  }
}
