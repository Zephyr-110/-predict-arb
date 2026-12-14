import { inferOutcomeFromPrices, type PredictMarketInfo } from '../feeds/predictRest.ts';
import type { RoundOutcome } from '../math/orderbook.ts';
import type { StrategyStore } from '../storage/store.ts';
import type { ActiveRoundContext } from './paperRunner.ts';

export const UNSETTLED_ROUND_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface SettlementRecoveryResult {
  recoveredRoundIds: string[];
  expiredRoundIds: string[];
}

export interface SettlementLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

const defaultLogger: SettlementLogger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

interface UnsettledRoundState {
  store: StrategyStore;
  unresolvedRounds: Map<string, ActiveRoundContext>;
  nowMs: number;
  maxAgeMs?: number;
  logger?: SettlementLogger;
}

/** Expire the in-memory backlog independently of REST progress. */
export function expireUnsettledRounds(params: UnsettledRoundState): string[] {
  const maxAgeMs = params.maxAgeMs ?? UNSETTLED_ROUND_MAX_AGE_MS;
  const log = params.logger ?? defaultLogger;
  const expiredRoundIds: string[] = [];
  for (const [roundId, round] of params.unresolvedRounds) {
    if (params.nowMs - round.endsAtMs <= maxAgeMs || params.store.isRoundSettled(roundId)) continue;
    params.store.markRoundSettlementExpired(roundId, params.nowMs);
    params.unresolvedRounds.delete(roundId);
    expiredRoundIds.push(roundId);
    log.warn(
      `[SETTLE-POLL] Marked expired & skipped (>24h): round=${roundId} market=${round.marketId} ended=${new Date(round.endsAtMs).toISOString()}`,
    );
  }
  return expiredRoundIds;
}

/**
 * Recover unsettled rounds (`outcome IS NULL`) from SQLite into `unresolvedRounds` on startup.
 *
 * Safeguards:
 * - Already-settled rounds (`outcome IS NOT NULL`) are never returned by SQLite query.
 * - Rounds ended more than `maxAgeMs` ago (default 24h) are marked `settlement_expired_at_ms`
 *   in SQLite, logged once, and skipped so they never spam REST polling on future restarts.
 */
export function recoverUnsettledRounds(params: {
  store: StrategyStore;
  targetSymbol?: string;
  nowMs: number;
  unresolvedRounds: Map<string, ActiveRoundContext>;
  maxAgeMs?: number;
  logger?: SettlementLogger;
}): SettlementRecoveryResult {
  const maxAgeMs = params.maxAgeMs ?? UNSETTLED_ROUND_MAX_AGE_MS;
  const log = params.logger ?? defaultLogger;
  const rows = params.store.getUnsettledRounds(params.targetSymbol);

  const recoveredRoundIds: string[] = [];
  const expiredRoundIds: string[] = [];

  for (const r of rows) {
    if (params.nowMs - r.endsAtMs > maxAgeMs) {
      params.store.markRoundSettlementExpired(r.roundId, params.nowMs);
      expiredRoundIds.push(r.roundId);
      log.warn(
        `[SETTLE-RECOVER] Marked expired & skipped (>24h): round=${r.roundId} market=${r.marketId} ended=${new Date(r.endsAtMs).toISOString()}`,
      );
      continue;
    }

    if (!params.unresolvedRounds.has(r.roundId)) {
      params.unresolvedRounds.set(r.roundId, {
        roundId: r.roundId,
        marketId: r.marketId,
        symbol: r.symbol,
        startsAtMs: r.startsAtMs,
        endsAtMs: r.endsAtMs,
        s0: r.s0,
        feeRateBps: r.feeRateBps,
        delayMs: r.delayMs,
        isRemovalLocked: r.isRemovalLocked ?? null,
        priceFeedProvider: r.priceFeedProvider,
        tradingOpen: false,
      });
    }
    recoveredRoundIds.push(r.roundId);
  }

  if (recoveredRoundIds.length > 0) {
    log.info(
      `[SETTLE-RECOVER] Restored ${recoveredRoundIds.length} unsettled round(s) from SQLite: ${recoveredRoundIds.join(', ')}`,
    );
  }

  return { recoveredRoundIds, expiredRoundIds };
}

/**
 * Poll REST for every round in `unresolvedRounds`, guarding against duplicate settlement
 * and retiring rounds that remain unsettled past `maxAgeMs` (24h).
 */
export async function pollUnsettledRounds(params: UnsettledRoundState & {
  fetchMarket: (marketId: string) => Promise<Pick<PredictMarketInfo, 'variantData'>>;
  onResolved: (
    roundId: string,
    round: ActiveRoundContext,
    endPrice: number,
    outcome: RoundOutcome,
    resolvedAtMs: number,
  ) => void;
}): Promise<{ settledRoundIds: string[]; expiredRoundIds: string[]; skippedSettledIds: string[] }> {
  const log = params.logger ?? defaultLogger;
  const settledRoundIds: string[] = [];
  const expiredRoundIds = expireUnsettledRounds(params);
  const skippedSettledIds: string[] = [];

  for (const [roundId, r] of [...params.unresolvedRounds.entries()]) {
    if (params.unresolvedRounds.get(roundId) !== r) continue;

    // Guard against duplicate settlement
    if (params.store.isRoundSettled(roundId)) {
      params.unresolvedRounds.delete(roundId);
      skippedSettledIds.push(roundId);
      continue;
    }

    if (params.nowMs < r.endsAtMs + 2000) continue;

    try {
      const updated = await params.fetchMarket(r.marketId);
      if (params.unresolvedRounds.get(roundId) !== r) continue;
      const endPrice = updated.variantData?.endPrice;
      const outcome = inferOutcomeFromPrices(r.s0, endPrice);
      if (outcome !== null && endPrice !== null && endPrice !== undefined) {
        if (params.store.isRoundSettled(roundId)) {
          params.unresolvedRounds.delete(roundId);
          skippedSettledIds.push(roundId);
          continue;
        }
        params.onResolved(roundId, r, endPrice, outcome, params.nowMs);
        params.unresolvedRounds.delete(roundId);
        settledRoundIds.push(roundId);
        log.info(`[SETTLED] round=${roundId} S0=${r.s0} end=${endPrice} outcome=${outcome}`);
      }
    } catch (err) {
      log.error(
        `[SETTLE-POLL] ${roundId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { settledRoundIds, expiredRoundIds, skippedSettledIds };
}
