import { EventEmitter } from 'node:events';
import type { RuntimeConfig } from '../config/specV21.ts';
import {
  normalizeYesOrderbook,
  type DualSideBook,
  type RawOrderbookSnapshot,
} from '../math/orderbook.ts';
import { parseOrderbookPayload } from './predictRest.ts';

export interface PredictWsEvents {
  open: [];
  close: [{ code: number; reason: string }];
  error: [Error];
  heartbeat: [{ serverTsMs: number; localRecvMs: number }];
  orderbook: [{ marketId: string; raw: RawOrderbookSnapshot; book: DualSideBook }];
  tradingStatus: [{ marketId: string; data: Record<string, unknown>; localRecvMs: number }];
  marketStatus: [{ marketId: string; data: Record<string, unknown>; localRecvMs: number }];
  marketChanged: [{ marketId: string; data: Record<string, unknown>; localRecvMs: number }];
}

/**
 * Predict.fun WebSocket Client (`wss://ws.predict.fun/ws`).
 *
 * Verified protocol requirements:
 * - Node 24 native WebSocket automatically sends `permessage-deflate; client_max_window_bits` (RFC 7692).
 * - Authenticates via `x-api-key` header (or `?apiKey=` fallback).
 * - Echoes server 15s heartbeats (`{ method: "heartbeat", data }`) to prevent code 1000 disconnect.
 * - Subscribes to `predictOrderbook/{marketId}`, `predictTradingStatus/{marketId}`,
 *   `predictMarketStatus/{marketId}`, and `predictMarketChanged/{marketId}`.
 */
export class PredictWsClient extends EventEmitter<PredictWsEvents> {
  private readonly wsUrl: string;
  private readonly apiKey: string;
  private readonly activeTopics = new Set<string>();
  private socket: WebSocket | null = null;
  private nextRequestId = 1;
  private closedByUser = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  public lastHeartbeatRecvMs: number | null = null;
  public lastMessageRecvMs: number | null = null;

  constructor(config: Pick<RuntimeConfig, 'predictWsUrl' | 'predictApiKey'>) {
    super();
    this.wsUrl = config.predictWsUrl;
    this.apiKey = config.predictApiKey;
  }

  public connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  private openSocket(): void {
    if (this.closedByUser) return;

    // Node 24 WebSocket supports { headers } init option + permessage-deflate natively
    const init = this.apiKey ? ({ headers: { 'x-api-key': this.apiKey } } as unknown as string[]) : undefined;
    const ws = new WebSocket(this.wsUrl, init);
    this.socket = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempts = 0;
      this.emit('open');
      // Re-subscribe all tracked topics
      for (const topic of this.activeTopics) {
        this.sendJson({
          method: 'subscribe',
          requestId: this.nextRequestId++,
          params: [topic],
        });
      }
    });

    ws.addEventListener('message', (event) => {
      const localRecvMs = Date.now();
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
        // Mandatory heartbeat echo
        this.sendJson({ method: 'heartbeat', data });
        this.lastHeartbeatRecvMs = localRecvMs;
        const serverTsMs = typeof data === 'number' ? data : Number(data);
        this.emit('heartbeat', {
          serverTsMs: Number.isFinite(serverTsMs) ? serverTsMs : localRecvMs,
          localRecvMs,
        });
        return;
      }

      if (!topic || typeof msg.data !== 'object' || msg.data === null) {
        return;
      }

      const data = msg.data as Record<string, unknown>;

      if (topic.startsWith('predictOrderbook/')) {
        const marketId = topic.slice('predictOrderbook/'.length);
        const raw = parseOrderbookPayload(marketId, data, localRecvMs);
        const book = normalizeYesOrderbook(raw);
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
    });

    ws.addEventListener('error', () => {
      this.emit('error', new Error('Predict.fun WebSocket error'));
    });

    ws.addEventListener('close', (ev) => {
      this.emit('close', { code: ev.code, reason: ev.reason });
      if (!this.closedByUser) {
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempts, 5)));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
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
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.close(1000, 'client shutdown');
      this.socket = null;
    }
  }
}
