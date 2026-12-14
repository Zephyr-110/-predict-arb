/**
 * Clean sample epoch boundary: 2026-12-14T16:37:00+08:00 (2026-12-14T08:37:00.000Z),
 * corresponding to the hardening deploy (commit 57798da).
 *
 * Why this epoch boundary exists:
 * Pre-epoch data (`ts < EPOCH_START_MS`) was collected prior to the hardening deploy
 * (`57798da`) and is polluted by:
 *   1. Repeated OOM crashes and forced 60-minute volatility cold starts that fragmented
 *      sampling and distorted round/window coverage.
 *   2. Restart overwrite risk on in-flight / same-round `trade_signals` prior to
 *      deterministic `signalId` + `INSERT OR IGNORE` and `roundLocks` recovery.
 *
 * Segmentation contract:
 * - Clean segment (`ts >= EPOCH_START_MS`): default for ALL headline dashboard stats,
 *   calibration metrics, decision gates (K1-K6), canary promotion criteria (P1-P6),
 *   day counts, Fixed-1U shadow ledger, and L2 slippage shadow.
 * - Reference segment (`ts < EPOCH_START_MS`): retained strictly as a separate,
 *   clearly labeled historical reference view; NEVER mixed into headline numbers
 *   or decision gates.
 */
export const EPOCH_START_ISO = '2026-12-14T16:37:00+08:00' as const;
export const EPOCH_START_UTC_ISO = '2026-12-14T08:37:00.000Z' as const;
export const EPOCH_START_MS = Date.parse(EPOCH_START_ISO); // 1797237420000
export const EPOCH_DEPLOY_COMMIT = '57798da' as const;
export const EPOCH_REASON =
  '2026-12-14 16:37 (+08:00) hardening 部署 (57798da) 样本分界：分界前数据受 OOM 频繁冷启动与重启覆盖风险污染，仅作独立历史参考段展示，绝不混入主口径统计、校准与决策门。' as const;
export const REFERENCE_SEGMENT_LABEL =
  '历史参考段（分界前 ts < 2026-12-14 16:37 +08:00 · 不计入主口径与决策门）' as const;

export const MS_PER_DAY = 86_400_000;
export const FULL_DAY_ROUNDS_5M = 288; // 24h * 12 five-minute rounds/hour
/**
 * Minimum clean 5-minute rounds required within a completed 24h epoch-day bucket
 * for that day to count as a valid operating day (50% uptime = 144 of 288 rounds/day).
 */
export const MIN_ROUNDS_PER_VALID_DAY = 144;

export type SampleSegment = 'clean' | 'reference';

export interface TimestampRangeFilter {
  /** Inclusive lower timestamp bound in epoch ms (`ts >= minTsMs`). */
  minTsMs?: number;
  /** Exclusive upper timestamp bound in epoch ms (`ts < maxTsMsExclusive`). */
  maxTsMsExclusive?: number;
}

export interface CleanElapsedDaysOptions {
  /** Reference wall-clock timestamp in ms (e.g. `Date.now()`). */
  nowMs: number;
  /** Clean epoch boundary in ms (defaults to `EPOCH_START_MS`). */
  epochStartMs?: number;
  /** Minimum clean rounds required in a completed 24h bucket to count as a valid day (defaults to 144). */
  minRoundsPerValidDay?: number;
}

export interface CleanElapsedDaysResult {
  /** Valid completed operating days (`min(wallElapsedDays, validCompletedDayCount)`). */
  elapsedDays: number;
  /** Completed wall-clock 24h periods since epoch: `max(0, floor((nowMs - epochStartMs) / 86400000))`. */
  wallElapsedDays: number;
  /** Completed 24h epoch-day buckets (`0 <= k < wallElapsedDays`) with `>= minRoundsPerValidDay` clean rounds. */
  validCompletedDayCount: number;
}

/**
 * Compute clean elapsed operating days since `epochStartMs` without counting partial or down days:
 * 1. `wallElapsedDays = max(0, floor((nowMs - epochStartMs) / 86400000))` ensures any in-progress
 *    partial 24h period is NEVER counted as a full day.
 * 2. Among completed 24h epoch-day buckets `k in [0, wallElapsedDays - 1]`, only buckets with
 *    at least `minRoundsPerValidDay` clean rounds (`startsAtMs >= epochStartMs`) count as valid days,
 *    preventing downtime / outage days from inflating `elapsedDays`.
 */
export function computeCleanElapsedDays(
  roundStartsAtMs: readonly number[],
  options: CleanElapsedDaysOptions,
): CleanElapsedDaysResult {
  const epochStartMs = options.epochStartMs ?? EPOCH_START_MS;
  const minRoundsPerValidDay = Math.max(
    1,
    Math.floor(options.minRoundsPerValidDay ?? MIN_ROUNDS_PER_VALID_DAY),
  );
  const wallElapsedDays = Number.isFinite(options.nowMs)
    ? Math.max(0, Math.floor((options.nowMs - epochStartMs) / MS_PER_DAY))
    : 0;

  if (wallElapsedDays === 0) {
    return { elapsedDays: 0, wallElapsedDays: 0, validCompletedDayCount: 0 };
  }

  const countsByBucket = new Map<number, number>();
  for (let i = 0; i < roundStartsAtMs.length; i++) {
    const ts = roundStartsAtMs[i]!;
    if (!Number.isFinite(ts) || ts < epochStartMs) continue;
    const bucket = Math.floor((ts - epochStartMs) / MS_PER_DAY);
    if (bucket >= 0 && bucket < wallElapsedDays) {
      countsByBucket.set(bucket, (countsByBucket.get(bucket) ?? 0) + 1);
    }
  }

  let validCompletedDayCount = 0;
  for (const count of countsByBucket.values()) {
    if (count >= minRoundsPerValidDay) {
      validCompletedDayCount++;
    }
  }

  return {
    elapsedDays: Math.min(wallElapsedDays, validCompletedDayCount),
    wallElapsedDays,
    validCompletedDayCount,
  };
}

/**
 * Returns true if `tsMs` belongs to the clean post-epoch segment (`tsMs >= epochStartMs`).
 */
export function isCleanEpochTs(tsMs: number, epochStartMs: number = EPOCH_START_MS): boolean {
  return Number.isFinite(tsMs) && tsMs >= epochStartMs;
}

/**
 * Classify a timestamp into `'clean'` (`tsMs >= epochStartMs`) or `'reference'` (`tsMs < epochStartMs`).
 */
export function classifyEpochSegment(
  tsMs: number,
  epochStartMs: number = EPOCH_START_MS,
): SampleSegment {
  return isCleanEpochTs(tsMs, epochStartMs) ? 'clean' : 'reference';
}

/**
 * Check whether `tsMs` matches an optional `[minTsMs, maxTsMsExclusive)` timestamp filter.
 */
export function matchesTimestampRange(
  tsMs: number | null | undefined,
  filter?: TimestampRangeFilter,
): boolean {
  if (!filter || (filter.minTsMs === undefined && filter.maxTsMsExclusive === undefined)) {
    return true;
  }
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs)) {
    return false;
  }
  if (filter.minTsMs !== undefined && tsMs < filter.minTsMs) {
    return false;
  }
  if (filter.maxTsMsExclusive !== undefined && tsMs >= filter.maxTsMsExclusive) {
    return false;
  }
  return true;
}
