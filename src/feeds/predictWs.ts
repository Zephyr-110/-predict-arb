import { EventEmitter } from 'node:events';
import type { RuntimeConfig } from '../config/specV21.ts';
import {
  normalizeYesOrderbook,
  type DualSideBook,
  type OrderbookNormalizeOptions,
  type RawOrderbookSnapshot,
} from '../math/orderbook.ts';
import { quantile } from '../math/stats.ts';
import type { WsLike } from './binanceWs.ts';
import { parseOrderbookPayload } from './predictRest.ts';

export interface PredictWsEvents {
  open: [];
  reconnected: [{ marketIds: string[] }];
  reconnectScheduled: [{ reason: 'watchdog' | 'close'; attempt: number }];
  close: [{ code: number; reason: string }];
  error: [Error];
  heartbeat: [{ serverTsMs: number; localRecvMs: number; clockOffsetMs: number }];
  orderbook: [{ marketId: string; raw: RawOrderbookSnapshot; book: DualSideBook }];
  droppedOrderbook: [{ marketId: string; incomingVersion: number; lastVersion: number }];
  tradingStatus: [{ marketId: string; data: Record<string, unknown>; localRecvMs: number }];
  marketStatus: [{ marketId: string; data: Record<string, unknown>; localRecvMs: number }];
  marketChanged: [{ marketId: string; data: Record<string, unknown>; localRecvMs: number }];
}

export interface PredictWsClientOptions {
  /** Watchdog stall timeout in ms (default 40_000 ms: > 2x 15s heartbeat interval). */
  stallTimeoutMs?: number;
  watchdogIntervalMs?: number;
  reconnectBaseMs?: number;
  orderbookOptions?: OrderbookNormalizeOptions;
  wsFactory?: (url: string, init?: unknown) => WsLike;
  now?: () => number;
}

/**
 * Predict.fun WebSocket Client (`wss://ws.predict.fun/ws`).
 *
 * Verified protocol & resilience features:
 * - Node 24 native WebSocket automatically sends `permessage-deflate` (RFC 7692) + `x-api-key`.
 * - Echoes server 15s heartbeats (`{ method: "heartbeat", data }`) & calibrates server clock offset.
 * - 40s stall watchdog closes stale socket & triggers a single clean reconnect (zero dual streams).
 * - Monotonic orderbook `version` guard drops out-of-order / stale packets.
 * - Clears version cache and emits `reconnected` so callers wipe book cache and REST-align.
 */
export class PredictWsClient extends EventEmitter<PredictWsEvents> {
  private readonly wsUrl: string;
  private readonly apiKey: string;
  private readonly stallTimeoutMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly orderbookOptions: OrderbookNormalizeOptions;
  private readonly wsFactory: (url: string, init?: unknown) => WsLike;
  private readonly now: () => number;

  private readonly activeTopics = new Set<string>();
  private readonly lastBookVersion = new Map<
    string,
    { version: number; updateTimestampMs: number }
  >();
  private readonly clockOffsetSamples: number[] = [];

  private socket: WsLike | null = null;
  private socketGen = 0;
  private hasOpenedOnce = false;
  private nextRequestId = 1;
  private closedByUser = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private connectStartMs: number | null = null;

  public lastHeartbeatRecvMs: number | null = null;
  public lastMessageRecvMs: number | null = null;
  public droppedOutOfOrderCount = 0;

  constructor(
    config: Pick<RuntimeConfig, 'predictWsUrl' | 'predictApiKey'>,
    options?: PredictWsClientOptions,
  ) {
    super();
    this.wsUrl = config.predictWsUrl;
    this.apiKey = config.predictApiKey;
    this.stallTimeoutMs = options?.stallTimeoutMs ?? 40_000;
    this.watchdogIntervalMs = options?.watchdogIntervalMs ?? 2_000;
    this.reconnectBaseMs = options?.reconnectBaseMs ?? 1_000;
    this.orderbookOptions = options?.orderbookOptions ?? {};
    this.wsFactory =
      options?.wsFactory ??
      ((url, init) => new WebSocket(url, init as string[] | undefined));
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Median estimated (predictServerTimeMs - localTimeMs) from WS heartbeats, or null if uncalibrated.
   */
  public getClockOffsetMs(): number | null {
    if (this.clockOffsetSamples.length === 0) return null;
    return quantile(this.clockOffsetSamples, 0.5);
  }

  public getSubscribedMarketIds(): string[] {
    const ids = new Set<string>();
    for (const topic of this.activeTopics) {
      if (topic.startsWith('predictOrderbook/')) {
        ids.add(topic.slice('predictOrderbook/'.length));
      }
    }
    return [...ids];
  }

  public resetMarketVersion(marketId: string): void {
    this.lastBookVersion.delete(marketId);
  }

  public connect(): void {
    this.closedByUser = false;
    this.openSocket();
    this.startWatchdog();
  }

  private startWatchdog(): void {
    if (this.watchdogTimer !== null) return;
    this.watchdogTimer = setInterval(() => {
      this.checkWatchdog();
    }, this.watchdogIntervalMs);
  }

  /**
   * Actively close and trigger ONE clean reconnect if >40s without any WS message or heartbeat.
   */
  public checkWatchdog(): void {
    if (this.closedByUser || this.socket === null || this.reconnectTimer !== null) return;
    const nowMs = this.now();
    const refMs = Math.max(
      this.lastMessageRecvMs ?? 0,
      this.lastHeartbeatRecvMs ?? 0,
      this.connectStartMs ?? 0,
    );
    if (refMs > 0 && nowMs - refMs > this.stallTimeoutMs) {
      this.forceReconnect('watchdog');
    }
  }

  private forceReconnect(reason: 'watchdog' | 'close'): void {
    if (this.closedByUser || this.reconnectTimer !== null) return;
    const old = this.socket;
    this.socketGen++;
    this.socket = null;
    this.lastBookVersion.clear();
    try {
      old?.close(4000, 'watchdog timeout');
    } catch {
      // ignore
    }
    const attempt = ++this.reconnectAttempts;
    const delayMs = Math.min(30_000, this.reconnectBaseMs * Math.pow(2, Math.min(attempt - 1, 5)));
    this.emit('reconnectScheduled', { reason, attempt });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private openSocket(): void {
    if (this.closedByUser || this.socket !== null) return;
    const gen = ++this.socketGen;
    this.connectStartMs = this.now();

    const init = this.apiKey ? { headers: { 'x-api-key': this.apiKey } } : undefined;
    const ws = this.wsFactory(this.wsUrl, init);
    this.socket = ws;

    ws.addEventListener('open', () => {
      if (gen !== this.socketGen) return;
      this.reconnectAttempts = 0;
      this.connectStartMs = this.now();
      this.lastMessageRecvMs = this.connectStartMs;
      this.lastBookVersion.clear();

      const isReconnect = this.hasOpenedOnce;
      this.hasOpenedOnce = true;

      this.emit('open');
      if (isReconnect) {
        this.emit('reconnected', { marketIds: this.getSubscribedMarketIds() });
      }

      for (const topic of this.activeTopics) {
        this.sendJson({
          method: 'subscribe',
          requestId: this.nextRequestId++,
          params: [topic],
        });
      }
    });

    ws.addEventListener('message', (event) => {
      if (gen !== this.socketGen) return;
      try {
        const localRecvMs = this.now();
        this.lastMessageRecvMs = localRecvMs;
        const text = typeof event.data === 'string' ? event.data : String(event.data);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }

        const topic = typeof msg.topic === 'string' ? msg.topic : '';
        if (topic === 'heartbeat') {
          const data = msg.data;
          this.sendJson({ method: 'heartbeat', data });
          this.lastHeartbeatRecvMs = localRecvMs;
          const parsedTs = typeof data === 'number' ? data : Number(data);
          const serverTsMs = Number.isFinite(parsedTs)
            ? parsedTs > 1e12
              ? parsedTs
              : parsedTs * 1000
            : localRecvMs;
          const offset = serverTsMs - localRecvMs;
          // Sanity check offset within ±60s to avoid non-epoch heartbeat counters polluting clock offset
          if (Math.abs(offset) <= 60_000) {
            this.clockOffsetSamples.push(offset);
            if (this.clockOffsetSamples.length > 9) this.clockOffsetSamples.shift();
          }
          this.emit('heartbeat', {
            serverTsMs,
            localRecvMs,
            clockOffsetMs: offset,
          });
          return;
        }

        if (!topic || typeof msg.data !== 'object' || msg.data === null) {
          return;
        }

        const data = msg.data as Record<string, unknown>;

        if (topic.startsWith('predictOrderbook/')) {
          if (!this.activeTopics.has(topic)) return;
          const marketId = topic.slice('predictOrderbook/'.length);
          const raw = parseOrderbookPayload(marketId, data, localRecvMs);

          // Monotonic version check: drop strictly older version (or stale timestamp on same version)
          const prev = this.lastBookVersion.get(marketId);
          if (
            prev &&
            (raw.version < prev.version ||
              (raw.version === prev.version && raw.updateTimestampMs < prev.updateTimestampMs))
          ) {
            this.droppedOutOfOrderCount++;
            this.emit('droppedOrderbook', {
              marketId,
              incomingVersion: raw.version,
              lastVersion: prev.version,
            });
            return;
          }
          this.lastBookVersion.set(marketId, {
            version: raw.version,
            updateTimestampMs: raw.updateTimestampMs,
          });

          const book = normalizeYesOrderbook(raw, this.orderbookOptions);
          this.emit('orderbook', { marketId, raw, book });
        } else if (topic.startsWith('predictTradingStatus/')) {
          const marketId = topic.slice('predictTradingStatus/'.length);
          this.emit('tradingStatus', { marketId, data, localRecvMs });
        } else if (topic.startsWith('predictMarketStatus/')) {
          const marketId = topic.slice('predictMarketStatus/'.length);
          this.emit('marketStatus', { marketId, data, localRecvMs });
        } else if (topic.startsWith('predictMarketChanged/')) {
          const marketId = topic.slice('predictMarketChanged/'.length);
          this.emit('marketChanged', { marketId, data, localRecvMs });
        }
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener('error', () => {
      if (gen !== this.socketGen) return;
      this.emit('error', new Error('Predict.fun WebSocket error'));
    });

    ws.addEventListener('close', (ev) => {
      if (gen !== this.socketGen) return;
      this.socket = null;
      this.emit('close', { code: ev.code ?? 1006, reason: ev.reason ?? '' });
      if (!this.closedByUser) {
        this.forceReconnect('close');
      }
    });
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.socket && this.socket.readyState === 1 && typeof this.socket.send === 'function') {
      this.socket.send(JSON.stringify(payload));
    }
  }

  public subscribeTopic(topic: string): void {
    if (this.activeTopics.has(topic)) return;
    this.activeTopics.add(topic);
    this.sendJson({
      method: 'subscribe',
      requestId: this.nextRequestId++,
      params: [topic],
    });
  }

  public unsubscribeTopic(topic: string): void {
    if (!this.activeTopics.delete(topic)) return;
    if (topic.startsWith('predictOrderbook/')) {
      this.resetMarketVersion(topic.slice('predictOrderbook/'.length));
    }
    this.sendJson({
      method: 'unsubscribe',
      requestId: this.nextRequestId++,
      params: [topic],
    });
  }

  public subscribeMarket(marketId: string): void {
    this.subscribeTopic(`predictOrderbook/${marketId}`);
    this.subscribeTopic(`predictTradingStatus/${marketId}`);
    this.subscribeTopic(`predictMarketStatus/${marketId}`);
    this.subscribeTopic(`predictMarketChanged/${marketId}`);
  }

  public unsubscribeMarket(marketId: string): void {
    this.unsubscribeTopic(`predictOrderbook/${marketId}`);
    this.unsubscribeTopic(`predictTradingStatus/${marketId}`);
    this.unsubscribeTopic(`predictMarketStatus/${marketId}`);
    this.unsubscribeTopic(`predictMarketChanged/${marketId}`);
  }

  public close(): void {
    this.closedByUser = true;
    this.socketGen++;
    this.lastBookVersion.clear();
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      this.socket?.close(1000, 'client shutdown');
    } catch {
      // ignore
    }
    this.socket = null;
  }
}
