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

export interface PredictSpeedBump {
  delayMs: number | null;
  isRemovalLocked: boolean | null;
  liveDelayMs: number | null;
  liveFrom: string | null;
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
  makerFeeBps: number | null;
  delayMs: number | null;
  isRemovalLocked: boolean | null;
  speedBump: PredictSpeedBump | null;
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

function asBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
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

function parseSpeedBump(raw: Record<string, unknown>): PredictSpeedBump | null {
  const sb = asRecord(raw.speedBump);
  if (!sb) return null;
  return {
    delayMs: asNum(sb.delayMs),
    isRemovalLocked: asBool(sb.isRemovalLocked),
    liveDelayMs: asNum(sb.liveDelayMs),
    liveFrom: typeof sb.liveFrom === 'string' ? sb.liveFrom : null,
  };
}

function parseWindowFromSlug(slug: string): { startsAtMs: number; endsAtMs: number } | null {
  // Matches slugs like "btc-updown-5m-1797163800" or "btc-updown-15m-1797165900"
  const m = slug.match(/-(\d+)m-(\d{10})$/i);
  if (!m) return null;
  const durationMin = Number(m[1]);
  const startSec = Number(m[2]);
  if (!Number.isFinite(durationMin) || !Number.isFinite(startSec) || durationMin <= 0) return null;
  const startsAtMs = startSec * 1000;
  return { startsAtMs, endsAtMs: startsAtMs + durationMin * 60_000 };
}

function parseWindowFromRewards(raw: Record<string, unknown>): {
  startsAtMs: number | null;
  endsAtMs: number | null;
} {
  const rewards = asRecord(raw.rewards);
  const schedule = rewards && Array.isArray(rewards.schedule) ? rewards.schedule : [];
  const first = asRecord(schedule[0]);
  if (!first) return { startsAtMs: null, endsAtMs: null };
  return {
    startsAtMs: asDateMs(first.startsAt),
    endsAtMs: asDateMs(first.endsAt),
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

  const categorySlug = asStr(raw.categorySlug, fallbackCategorySlug);
  const slug = asStr(raw.slug);
  const speedBump = parseSpeedBump(raw);

  // Nested speedBump.delayMs takes precedence (verified on live Predict.fun JSON)
  const delayMs =
    speedBump?.delayMs ?? asNum(raw.delayMs ?? raw.speedBumpMs ?? raw.liveDelayMs);
  const isRemovalLocked =
    speedBump?.isRemovalLocked ?? asBool(raw.isRemovalLocked);

  const rewardsWin = parseWindowFromRewards(raw);
  const slugWin = parseWindowFromSlug(categorySlug || slug);

  const startsAtMs =
    asDateMs(raw.startsAt ?? raw.startTime ?? raw.openTime) ??
    rewardsWin.startsAtMs ??
    slugWin?.startsAtMs ??
    null;
  const endsAtMs =
    asDateMs(raw.endsAt ?? raw.endTime ?? raw.closeTime ?? raw.resolvesAt) ??
    rewardsWin.endsAtMs ??
    slugWin?.endsAtMs ??
    null;

  return {
    id,
    title: asStr(raw.title ?? raw.question ?? raw.name),
    slug,
    categorySlug,
    status: asStr(raw.status, 'UNKNOWN').toUpperCase(),
    tradingStatus: asStr(raw.tradingStatus ?? raw.status, 'UNKNOWN').toUpperCase(),
    marketVariant: asStr(raw.marketVariant ?? raw.variant, 'UNKNOWN').toUpperCase(),
    feeRateBps: asNum(raw.feeRateBps),
    makerFeeBps: asNum(raw.makerFeeBps),
    delayMs,
    isRemovalLocked,
    speedBump,
    startsAtMs,
    endsAtMs,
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

export interface PredictRestClientOptions {
  timeoutMs?: number;
  /** Backoff delays in ms before retry #1, #2, ... (default [500, 1500]). */
  retryDelaysMs?: readonly number[];
  /** Injectable sleep for deterministic unit/soak tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable fetch implementation for deterministic unit/soak tests. */
  fetchFn?: typeof fetch;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 1500];

export class PredictRestClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchFn: typeof fetch;

  constructor(
    config: Pick<RuntimeConfig, 'predictRestUrl' | 'predictApiKey'>,
    timeoutOrOptions: number | PredictRestClientOptions = 12000,
  ) {
    this.baseUrl = config.predictRestUrl.replace(/\/+$/, '');
    this.apiKey = config.predictApiKey;
    if (typeof timeoutOrOptions === 'number') {
      this.timeoutMs = timeoutOrOptions;
      this.retryDelaysMs = DEFAULT_RETRY_DELAYS_MS;
      this.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      this.fetchFn = fetch;
    } else {
      this.timeoutMs = timeoutOrOptions.timeoutMs ?? 12000;
      this.retryDelaysMs = timeoutOrOptions.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
      this.sleep =
        timeoutOrOptions.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
      this.fetchFn = timeoutOrOptions.fetchFn ?? fetch;
    }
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

    const maxAttempts = this.retryDelaysMs.length + 1;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await this.fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          // Don't retry 4xx auth/not_found errors (except 429 rate limit)
          if (res.status >= 400 && res.status < 500 && res.status !== 429) {
            throw new Error(`Predict REST ${path} failed (${res.status}): ${text.slice(0, 300)}`);
          }
          throw new Error(`Predict REST ${path} retryable (${res.status}): ${text.slice(0, 300)}`);
        }
        return await res.json();
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('failed (4')) throw err;
        const backoffMs = this.retryDelaysMs[attempt];
        if (backoffMs !== undefined && backoffMs > 0) {
          await this.sleep(backoffMs);
        }
      }
    }
    throw lastErr;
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
    let lastError: unknown = null;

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
    } catch (err) {
      lastError = err;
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
    } catch (err) {
      if (collected.size === 0) lastError = err;
    }

    if (collected.size === 0 && lastError) {
      throw lastError;
    }

    const nowMs = Date.now();
    const all = [...collected.values()];
    const matches = all.filter((m) => {
      // Strictly exclude resolved, closed, cancelled, or already-expired rounds
      if (
        m.status === 'RESOLVED' ||
        m.status === 'CANCELLED' ||
        m.tradingStatus === 'CLOSED' ||
        m.tradingStatus === 'RESOLVED'
      ) {
        return false;
      }
      if (m.endsAtMs !== null && m.endsAtMs <= nowMs) {
        return false;
      }
      const hay = `${m.title} ${m.slug} ${m.categorySlug} ${m.variantData?.priceFeedSymbol ?? ''}`.toUpperCase();
      const assetMatch =
        hay.includes(asset) ||
        (asset === 'BTC' && hay.includes('BITCOIN')) ||
        (asset === 'ETH' && hay.includes('ETHEREUM'));
      const is5m =
        /(?:^|[\s_-])5\s*M(?:$|[\s_-])|\b5[\s-]*MIN/i.test(hay) ||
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
