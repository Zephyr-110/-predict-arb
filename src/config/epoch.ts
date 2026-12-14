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

export type SampleSegment = 'clean' | 'reference';

export interface TimestampRangeFilter {
  /** Inclusive lower timestamp bound in epoch ms (`ts >= minTsMs`). */
  minTsMs?: number;
  /** Exclusive upper timestamp bound in epoch ms (`ts < maxTsMsExclusive`). */
  maxTsMsExclusive?: number;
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
