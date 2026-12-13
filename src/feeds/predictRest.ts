import type { RuntimeConfig } from '../config/specV21.ts';
import type { OrderLevel, RawOrderbookSnapshot, RoundOutcome } from '../math/orderbook.ts';

export interface CryptoUpDownVariantData {
  type?: string;
  priceFeedProvider?: string;
  priceFeedId?: string;
  priceFeedSymbol?: string;
  startPrice?: number | null;
  endPrice?: number | null;
}

export interface PredictMarketInfo {
  id: string;
  title: string;
  slug: string;
  categorySlug: string;
  status: string;
  tradingStatus: string;
  marketVariant: string;
  feeRateBps: number | null;
  delayMs: number | null;
  startsAtMs: number | null;
  endsAtMs: number | null;
  rulesText: string;
  outcomes: string[];
  variantData: CryptoUpDownVariantData | null;
  raw: Record<string, unknown>;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asDateMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? v : v * 1000;
  }
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function extractArray(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  const obj = asRecord(payload);
  if (!obj) return [];
  const data = obj.data ?? obj.markets ?? obj.categories ?? obj.series ?? obj.items;
  if (Array.isArray(data)) {
    return data.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  const nested = asRecord(data);
  if (nested) {
    for (const key of ['markets', 'items', 'edges', 'nodes', 'data']) {
      const candidate = nested[key];
      if (Array.isArray(candidate)) {
        return candidate
          .map((item) => {
            const rec = asRecord(item);
            if (!rec) return null;
            return asRecord(rec.node) ?? rec;
          })
          .filter((x): x is Record<string, unknown> => x !== null);
      }
    }
  }
  return [];
}

function parseVariantData(raw: Record<string, unknown>): CryptoUpDownVariantData | null {
  const vd =
    asRecord(raw.variantData) ??
    asRecord(raw.cryptoUpDownVariantData) ??
    asRecord(raw.priceData);
  if (!vd) return null;
  return {
    type: asStr(vd.type, undefined as unknown as string),
    priceFeedProvider: asStr(vd.priceFeedProvider, '') || undefined,
    priceFeedId: asStr(vd.priceFeedId, '') || undefined,
    priceFeedSymbol: asStr(vd.priceFeedSymbol, '') || undefined,
    startPrice: asNum(vd.startPrice),
    endPrice: asNum(vd.endPrice),
  };
}

export function normalizeMarket(
  raw: Record<string, unknown>,
  fallbackCategorySlug = '',
): PredictMarketInfo {
  const id = String(raw.id ?? raw.marketId ?? '');
  const outcomesRaw = Array.isArray(raw.outcomes) ? raw.outcomes : [];
  const outcomes = outcomesRaw
    .map((o) => {
      if (typeof o === 'string') return o;
      const rec = asRecord(o);
      return rec ? asStr(rec.name ?? rec.title ?? rec.label) : '';
    })
    .filter(Boolean);

  return {
    id,
    title: asStr(raw.title ?? raw.question ?? raw.name),
    slug: asStr(raw.slug),
    categorySlug: asStr(raw.categorySlug, fallbackCategorySlug),
    status: asStr(raw.status, 'UNKNOWN').toUpperCase(),
    tradingStatus: asStr(raw.tradingStatus ?? raw.status, 'UNKNOWN').toUpperCase(),
    marketVariant: asStr(raw.marketVariant ?? raw.variant, 'UNKNOWN').toUpperCase(),
    feeRateBps: asNum(raw.feeRateBps),
    delayMs: asNum(raw.delayMs ?? raw.speedBumpMs ?? raw.liveDelayMs),
    startsAtMs: asDateMs(raw.startsAt ?? raw.startTime ?? raw.openTime ?? raw.createdAt),
    endsAtMs: asDateMs(raw.endsAt ?? raw.endTime ?? raw.closeTime ?? raw.resolvesAt),
    rulesText: asStr(raw.description ?? raw.rules ?? raw.resolutionCriteria),
    outcomes,
    variantData: parseVariantData(raw),
    raw,
  };
}

export function inferOutcomeFromPrices(
  startPrice: number | null | undefined,
  endPrice: number | null | undefined,
): RoundOutcome | null {
  if (
    startPrice === null ||
    startPrice === undefined ||
    endPrice === null ||
    endPrice === undefined ||
    !Number.isFinite(startPrice) ||
    !Number.isFinite(endPrice)
  ) {
    return null;
  }
  if (endPrice > startPrice) return 'UP';
  if (endPrice < startPrice) return 'DOWN';
  return 'FLAT';
}

export class PredictRestClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(config: Pick<RuntimeConfig, 'predictRestUrl' | 'predictApiKey'>, timeoutMs = 10000) {
    this.baseUrl = config.predictRestUrl.replace(/\/+$/, '');
    this.apiKey = config.predictApiKey;
    this.timeoutMs = timeoutMs;
  }

  private async requestJson(path: string, query?: Record<string, string>): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== '') url.searchParams.set(k, v);
      }
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (this.apiKey) {
      headers['x-api-key'] = this.apiKey;
    }

    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Predict REST ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return res.json();
  }

  public async listSeries(marketVariant = 'CRYPTO_UP_DOWN'): Promise<Record<string, unknown>[]> {
    const json = await this.requestJson('/v1/series', { marketVariant });
    return extractArray(json);
  }

  public async listCategories(params?: {
    status?: string;
    marketVariant?: string;
    first?: number;
  }): Promise<Record<string, unknown>[]> {
    const query: Record<string, string> = {};
    if (params?.status) query.status = params.status;
    if (params?.marketVariant) query.marketVariant = params.marketVariant;
    if (params?.first) query.first = String(params.first);
    const json = await this.requestJson('/v1/categories', query);
    return extractArray(json);
  }

  public async listMarkets(params?: {
    status?: string;
    marketVariant?: string;
    first?: number;
  }): Promise<PredictMarketInfo[]> {
    const query: Record<string, string> = {};
    if (params?.status) query.status = params.status;
    if (params?.marketVariant) query.marketVariant = params.marketVariant;
    if (params?.first) query.first = String(params.first);
    const json = await this.requestJson('/v1/markets', query);
    return extractArray(json).map((m) => normalizeMarket(m));
  }

  public async getMarket(marketId: string): Promise<PredictMarketInfo> {
    const json = await this.requestJson(`/v1/markets/${encodeURIComponent(marketId)}`);
    const obj = asRecord(json);
    const data = asRecord(obj?.data) ?? obj ?? {};
    return normalizeMarket(data);
  }

  public async getOrderbook(marketId: string): Promise<RawOrderbookSnapshot> {
    const json = await this.requestJson(`/v1/markets/${encodeURIComponent(marketId)}/orderbook`);
    const localRecvMs = Date.now();
    const obj = asRecord(json);
    const data = asRecord(obj?.data) ?? obj ?? {};
    return parseOrderbookPayload(marketId, data, localRecvMs);
  }

  /**
   * Discover active 5-minute Up/Down crypto markets for a target symbol (e.g. BTCUSDT -> BTC).
   */
  public async discoverActive5mMarkets(
    targetSymbol = 'BTCUSDT',
    marketVariant = 'CRYPTO_UP_DOWN',
  ): Promise<PredictMarketInfo[]> {
    const asset = targetSymbol.replace(/USDT$|USD$|BUSD$|USDC$/i, '').toUpperCase();
    const collected = new Map<string, PredictMarketInfo>();

    // 1. Try /v1/categories first (embeds child markets per round)
    try {
      const categories = await this.listCategories({
        status: 'OPEN',
        marketVariant,
        first: 50,
      });
      for (const cat of categories) {
        const catSlug = asStr(cat.slug);
        const catMarkets = Array.isArray(cat.markets) ? cat.markets : [];
        for (const m of catMarkets) {
          const rec = asRecord(m);
          if (!rec) continue;
          const norm = normalizeMarket(rec, catSlug);
          if (norm.id) collected.set(norm.id, norm);
        }
      }
    } catch {
      // Fallback below
    }

    // 2. Also query /v1/markets directly
    try {
      const markets = await this.listMarkets({
        status: 'OPEN',
        marketVariant,
        first: 100,
      });
      for (const m of markets) {
        if (m.id && !collected.has(m.id)) {
          collected.set(m.id, m);
        }
      }
    } catch {
      // Surface if completely empty below
    }

    const all = [...collected.values()];
    const matches = all.filter((m) => {
      const hay = `${m.title} ${m.slug} ${m.categorySlug} ${m.variantData?.priceFeedSymbol ?? ''}`.toUpperCase();
      const assetMatch =
        hay.includes(asset) ||
        (asset === 'BTC' && hay.includes('BITCOIN')) ||
        (asset === 'ETH' && hay.includes('ETHEREUM'));
      const is5m =
        /\b5\s*M\b|\b5[\s-]*MIN/i.test(hay) ||
        (m.startsAtMs !== null &&
          m.endsAtMs !== null &&
          Math.abs(m.endsAtMs - m.startsAtMs - 300_000) <= 15_000);
      return assetMatch && is5m;
    });

    // Sort by soonest ending open round
    matches.sort((a, b) => (a.endsAtMs ?? Infinity) - (b.endsAtMs ?? Infinity));
    return matches;
  }
}

export function parseOrderLevels(raw: unknown): OrderLevel[] {
  if (!Array.isArray(raw)) return [];
  const out: OrderLevel[] = [];
  for (const item of raw) {
    if (Array.isArray(item) && item.length >= 2) {
      const p = Number(item[0]);
      const q = Number(item[1]);
      if (Number.isFinite(p) && Number.isFinite(q)) {
        out.push([p, q]);
      }
    } else {
      const rec = asRecord(item);
      if (rec) {
        const p = Number(rec.price ?? rec.p);
        const q = Number(rec.shares ?? rec.size ?? rec.amount ?? rec.q);
        if (Number.isFinite(p) && Number.isFinite(q)) {
          out.push([p, q]);
        }
      }
    }
  }
  return out;
}

export function parseOrderbookPayload(
  marketId: string,
  data: Record<string, unknown>,
  localRecvMs: number,
): RawOrderbookSnapshot {
  const pending = asRecord(data.settlementsPending);
  return {
    marketId: String(data.marketId ?? marketId),
    version: asNum(data.version) ?? 0,
    updateTimestampMs: asNum(data.updateTimestampMs) ?? localRecvMs,
    localRecvMs,
    asks: parseOrderLevels(data.asks),
    bids: parseOrderLevels(data.bids),
    settlementsPending: pending
      ? {
          asks: parseOrderLevels(pending.asks),
          bids: parseOrderLevels(pending.bids),
        }
      : undefined,
  };
}
