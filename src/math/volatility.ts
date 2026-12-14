import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { clip } from './stats.ts';

export interface SpotTick {
  price: number;
  tsMs: number;
  bid?: number;
  ask?: number;
}

export interface VolatilitySnapshot {
  ready: boolean;
  coldStart: boolean;
  validSeconds: number;
  fastReturnCount: number;
  slowReturnCount: number;
  badTicksFiltered: number;
  sigmaFast: number;
  sigmaSlow: number;
  sigmaEff: number;
  sSigma: number;
  lastSpotPrice: number | null;
  lastSpotTsMs: number | null;
}

export interface VolatilityCheckpointState {
  oneSecBars: Array<[number, number]>;
  ewmaVar10sRaw: number;
  fastReturnCount: number;
  slowSqReturns: number[];
  lastProcessedSec: number | null;
  lastAcceptedPrice: number | null;
  lastAcceptedTsMs: number | null;
}

interface PendingOutlier {
  price: number;
  tsMs: number;
}

/**
 * Binance Spot 1-second aggregator & realized volatility engine (Strategy v2.1).
 *
 * Rules enforced:
 * - Strict live 1-second spot aggregation (NO historical kline seeding).
 * - Bad tick filter (invalid price, inverted/wide quote, unconfirmed 1s spike).
 * - 60-minute cold start (requires 60 valid 1-minute returns).
 * - sigma_fast = sqrt(EWMA(r_10s^2)) * sqrt(6), half-life = 3 minutes (180s).
 * - sigma_slow = sqrt(mean(r_1min^2)), rolling 60 minutes.
 * - sigma_eff  = clip(sqrt(0.65 * sigma_fast^2 + 0.35 * sigma_slow^2), 0.0003, 0.0050).
 * - s_sigma    = clip(0.5 * |ln(sigma_fast / sigma_slow)|, 0.10, 0.25).
 */
export class SpotVolatilityEngine {
  private readonly cfg = STRATEGY_SPEC_V2_1.volatility;
  private readonly alpha10s: number;
  private readonly maxBridgeGapSec = 2;

  // Map from epochSecond -> last valid price in that second (rolling retention ~70m)
  private readonly oneSecBars = new Map<number, number>();
  private lastAcceptedPrice: number | null = null;
  private lastAcceptedTsMs: number | null = null;
  private lastProcessedSec: number | null = null;
  private last10sAnchorSec: number | null = null;
  private last10sAnchorPrice: number | null = null;
  private last1mAnchorSec: number | null = null;
  private last1mAnchorPrice: number | null = null;

  private pendingOutlier: PendingOutlier | null = null;
  private badTicksFiltered = 0;

  private ewmaVar10sRaw = 0;
  private fastReturnCount = 0;
  private readonly slowSqReturns: number[] = [];
  private resetAnchorOnNextTick = false;

  constructor() {
    this.alpha10s =
      1 - Math.pow(2, -this.cfg.fastReturnIntervalSec / this.cfg.fastHalfLifeSec);
  }

  /**
   * Process a single live Binance Spot tick.
   * Returns true if accepted, false if filtered as a bad tick.
   */
  public onSpotTick(tick: SpotTick): boolean {
    if (!Number.isFinite(tick.price) || tick.price <= 0 || !Number.isFinite(tick.tsMs)) {
      this.badTicksFiltered++;
      return false;
    }

    // Reject monotonic clock anomalies older than 5s behind latest tick
    if (this.lastAcceptedTsMs !== null && tick.tsMs < this.lastAcceptedTsMs - 5000) {
      this.badTicksFiltered++;
      return false;
    }

    // Quote sanity filter when BBO is available
    if (tick.bid !== undefined && tick.ask !== undefined) {
      if (
        !Number.isFinite(tick.bid) ||
        !Number.isFinite(tick.ask) ||
        tick.bid <= 0 ||
        tick.ask <= 0 ||
        tick.bid >= tick.ask
      ) {
        this.badTicksFiltered++;
        return false;
      }
      const spreadBps = ((tick.ask - tick.bid) / tick.price) * 1e4;
      if (spreadBps > this.cfg.maxBookSpreadBps) {
        this.badTicksFiltered++;
        return false;
      }
    }

    // Single-tick outlier confirmation filter
    if (this.lastAcceptedPrice !== null && this.lastAcceptedTsMs !== null) {
      const dtSec = Math.max(1, (tick.tsMs - this.lastAcceptedTsMs) / 1000);
      const absRet = Math.abs(Math.log(tick.price / this.lastAcceptedPrice));
      const est1sSigma = this.getCurrentSigmaEff() / Math.sqrt(60);
      const dynamicCap = Math.max(
        this.cfg.maxSingleTickLogReturn,
        this.cfg.maxSingleTickSigmaMultiple * est1sSigma * Math.sqrt(dtSec),
      );

      if (absRet > dynamicCap) {
        if (this.pendingOutlier !== null) {
          const distToPending = Math.abs(Math.log(tick.price / this.pendingOutlier.price));
          const pendingJump = Math.abs(
            Math.log(this.pendingOutlier.price / this.lastAcceptedPrice),
          );
          if (distToPending <= 0.5 * pendingJump) {
            // Confirmed genuine jump — accept pending price and current price
            const confirmed = this.pendingOutlier;
            this.pendingOutlier = null;
            this.acceptPrice(confirmed.price, confirmed.tsMs);
            this.acceptPrice(tick.price, tick.tsMs);
            return true;
          }
        }
        // Hold as unconfirmed outlier; if next tick reverts, this spike is dropped
        this.pendingOutlier = { price: tick.price, tsMs: tick.tsMs };
        this.badTicksFiltered++;
        return false;
      }
      // Normal tick arrived; clear any unconfirmed spike
      this.pendingOutlier = null;
    }

    this.acceptPrice(tick.price, tick.tsMs);
    return true;
  }

  private acceptPrice(price: number, tsMs: number): void {
    const sec = Math.floor(tsMs / 1000);
    const prevSec = this.lastProcessedSec;

    this.lastAcceptedPrice = price;
    this.lastAcceptedTsMs = tsMs;

    if (this.resetAnchorOnNextTick) {
      // Short-restart restore semantics: reuse genuine-gap behavior — never bridge across restart.
      this.resetAnchorOnNextTick = false;
      this.oneSecBars.set(sec, price);
      this.last10sAnchorSec = sec;
      this.last10sAnchorPrice = price;
      this.last1mAnchorSec = sec;
      this.last1mAnchorPrice = price;
      this.lastProcessedSec = sec;
      this.pruneOldBars(sec);
      return;
    }

    if (prevSec === null) {
      this.oneSecBars.set(sec, price);
      this.lastProcessedSec = sec;
      this.last10sAnchorSec = sec;
      this.last10sAnchorPrice = price;
      this.last1mAnchorSec = sec;
      this.last1mAnchorPrice = price;
      return;
    }

    if (sec <= prevSec) {
      // Update intra-second close for current second
      this.oneSecBars.set(sec, price);
      return;
    }

    // Finalize previous second(s) up to sec - 1 before recording new second
    const prevPrice = this.oneSecBars.get(prevSec) ?? price;
    const gap = sec - prevSec;

    if (gap <= this.maxBridgeGapSec + 1) {
      // Bridge at most maxBridgeGapSec quiet seconds while WS is live
      for (let s = prevSec + 1; s < sec; s++) {
        this.oneSecBars.set(s, prevPrice);
        this.onSecondClosed(s, prevPrice);
      }
      this.oneSecBars.set(sec, price);
      this.onSecondClosed(sec, price);
    } else {
      // Genuine stream gap: do NOT bridge or compute returns across disconnect
      this.oneSecBars.set(sec, price);
      this.last10sAnchorSec = sec;
      this.last10sAnchorPrice = price;
      this.last1mAnchorSec = sec;
      this.last1mAnchorPrice = price;
    }

    this.lastProcessedSec = sec;
    this.pruneOldBars(sec);
  }

  private onSecondClosed(sec: number, closePrice: number): void {
    // 10-second non-overlapping return for sigma_fast
    if (this.last10sAnchorSec === null || this.last10sAnchorPrice === null) {
      this.last10sAnchorSec = sec;
      this.last10sAnchorPrice = closePrice;
    } else if (sec - this.last10sAnchorSec >= this.cfg.fastReturnIntervalSec) {
      if (sec - this.last10sAnchorSec === this.cfg.fastReturnIntervalSec) {
        const r10s = Math.log(closePrice / this.last10sAnchorPrice);
        this.ewmaVar10sRaw =
          (1 - this.alpha10s) * this.ewmaVar10sRaw + this.alpha10s * r10s * r10s;
        this.fastReturnCount++;
      }
      this.last10sAnchorSec = sec;
      this.last10sAnchorPrice = closePrice;
    }

    // 60-second non-overlapping return for sigma_slow (rolling 60-min window)
    if (this.last1mAnchorSec === null || this.last1mAnchorPrice === null) {
      this.last1mAnchorSec = sec;
      this.last1mAnchorPrice = closePrice;
    } else if (sec - this.last1mAnchorSec >= this.cfg.slowReturnIntervalSec) {
      if (sec - this.last1mAnchorSec === this.cfg.slowReturnIntervalSec) {
        const r1m = Math.log(closePrice / this.last1mAnchorPrice);
        this.slowSqReturns.push(r1m * r1m);
        if (this.slowSqReturns.length > this.cfg.slowWindowMinutes) {
          this.slowSqReturns.shift();
        }
      }
      this.last1mAnchorSec = sec;
      this.last1mAnchorPrice = closePrice;
    }
  }

  private pruneOldBars(currentSec: number): void {
    const keepSeconds = 4200; // 70 minutes
    const cutoff = currentSec - keepSeconds;
    for (const key of this.oneSecBars.keys()) {
      if (key < cutoff) {
        this.oneSecBars.delete(key);
      } else {
        break;
      }
    }
  }

  private getCurrentSigmaFast(): number {
    if (this.fastReturnCount === 0) return this.cfg.sigmaEffMin;
    const denom = 1 - Math.pow(1 - this.alpha10s, this.fastReturnCount);
    const var10s = denom > 0 ? this.ewmaVar10sRaw / denom : this.ewmaVar10sRaw;
    return Math.sqrt(Math.max(var10s, 0)) * this.cfg.fastScaleToPerMin;
  }

  private getCurrentSigmaSlow(): number {
    if (this.slowSqReturns.length === 0) return this.cfg.sigmaEffMin;
    let sum = 0;
    for (let i = 0; i < this.slowSqReturns.length; i++) {
      sum += this.slowSqReturns[i]!;
    }
    return Math.sqrt(sum / this.slowSqReturns.length);
  }

  private getCurrentSigmaEff(): number {
    const fast = this.getCurrentSigmaFast();
    const slow = this.getCurrentSigmaSlow();
    const blended = Math.sqrt(
      this.cfg.fastVarianceWeight * fast * fast + this.cfg.slowVarianceWeight * slow * slow,
    );
    return clip(blended, this.cfg.sigmaEffMin, this.cfg.sigmaEffMax);
  }

  public exportCheckpoint(): VolatilityCheckpointState {
    return {
      oneSecBars: [...this.oneSecBars.entries()],
      ewmaVar10sRaw: this.ewmaVar10sRaw,
      fastReturnCount: this.fastReturnCount,
      slowSqReturns: [...this.slowSqReturns],
      lastProcessedSec: this.lastProcessedSec,
      lastAcceptedPrice: this.lastAcceptedPrice,
      lastAcceptedTsMs: this.lastAcceptedTsMs,
    };
  }

  /**
   * Restore SpotVolatilityEngine state from a recent checkpoint (gap <= 30s).
   * Resets 10s/1m return anchors and prevents bridging on the first post-restart tick,
   * reusing the exact genuine-gap semantics of `acceptPrice`.
   */
  public restoreCheckpoint(state: VolatilityCheckpointState, nowMs: number): boolean {
    if (
      !state ||
      !Array.isArray(state.oneSecBars) ||
      !Array.isArray(state.slowSqReturns) ||
      !Number.isFinite(state.ewmaVar10sRaw) ||
      state.ewmaVar10sRaw < 0 ||
      !Number.isInteger(state.fastReturnCount) ||
      state.fastReturnCount < 0
    ) {
      return false;
    }

    const validBars: Array<[number, number]> = [];
    for (const entry of state.oneSecBars) {
      if (
        Array.isArray(entry) &&
        entry.length >= 2 &&
        Number.isInteger(entry[0]) &&
        Number.isFinite(entry[1]) &&
        entry[1] > 0
      ) {
        validBars.push([entry[0], entry[1]]);
      }
    }
    validBars.sort((a, b) => a[0] - b[0]);

    const validSlow: number[] = [];
    for (const v of state.slowSqReturns) {
      if (Number.isFinite(v) && v >= 0) {
        validSlow.push(v);
      }
    }
    const trimmedSlow =
      validSlow.length > this.cfg.slowWindowMinutes
        ? validSlow.slice(validSlow.length - this.cfg.slowWindowMinutes)
        : validSlow;

    this.oneSecBars.clear();
    for (const [sec, price] of validBars) {
      this.oneSecBars.set(sec, price);
    }
    const nowSec = Math.floor(nowMs / 1000);
    if (Number.isFinite(nowSec)) {
      this.pruneOldBars(nowSec);
    }

    this.ewmaVar10sRaw = state.ewmaVar10sRaw;
    this.fastReturnCount = state.fastReturnCount;
    this.slowSqReturns.length = 0;
    for (const v of trimmedSlow) this.slowSqReturns.push(v);

    this.lastProcessedSec =
      state.lastProcessedSec !== null && Number.isInteger(state.lastProcessedSec)
        ? state.lastProcessedSec
        : validBars.length > 0
          ? validBars[validBars.length - 1]![0]
          : null;
    this.lastAcceptedPrice =
      state.lastAcceptedPrice !== null &&
      Number.isFinite(state.lastAcceptedPrice) &&
      state.lastAcceptedPrice > 0
        ? state.lastAcceptedPrice
        : this.lastProcessedSec !== null
          ? (this.oneSecBars.get(this.lastProcessedSec) ?? null)
          : null;
    this.lastAcceptedTsMs =
      state.lastAcceptedTsMs !== null && Number.isFinite(state.lastAcceptedTsMs)
        ? state.lastAcceptedTsMs
        : this.lastProcessedSec !== null
          ? this.lastProcessedSec * 1000
          : null;

    // Reset anchors & prevent bridging across restart gap
    this.last10sAnchorSec = null;
    this.last10sAnchorPrice = null;
    this.last1mAnchorSec = null;
    this.last1mAnchorPrice = null;
    this.pendingOutlier = null;
    this.resetAnchorOnNextTick = true;
    return true;
  }

  public getSnapshot(): VolatilitySnapshot {
    const sigmaFast = this.getCurrentSigmaFast();
    const sigmaSlow = this.getCurrentSigmaSlow();
    const sigmaEff = this.getCurrentSigmaEff();

    const eps = 1e-9;
    const rawSSigma =
      sigmaFast > eps && sigmaSlow > eps
        ? this.cfg.sSigmaMultiplier * Math.abs(Math.log(sigmaFast / sigmaSlow))
        : this.cfg.sSigmaMin;
    const sSigma = clip(rawSSigma, this.cfg.sSigmaMin, this.cfg.sSigmaMax);

    const coldStart = this.slowSqReturns.length < this.cfg.coldStartMinutes;

    return {
      ready: !coldStart && this.fastReturnCount > 0,
      coldStart,
      validSeconds: this.oneSecBars.size,
      fastReturnCount: this.fastReturnCount,
      slowReturnCount: this.slowSqReturns.length,
      badTicksFiltered: this.badTicksFiltered,
      sigmaFast,
      sigmaSlow,
      sigmaEff,
      sSigma,
      lastSpotPrice: this.lastAcceptedPrice,
      lastSpotTsMs: this.lastAcceptedTsMs,
    };
  }

  /**
   * Look up historical 1-second spot price closest to `tsMs` within `±toleranceSec`.
   * Returns null if no historical bar exists within tolerance (NEVER falls back to lastSpotPrice).
   */
  public getPriceAtMs(tsMs: number, toleranceSec = 1): number | null {
    if (!Number.isFinite(tsMs) || toleranceSec < 0) return null;
    const targetSec = Math.floor(tsMs / 1000);
    const exact = this.oneSecBars.get(targetSec);
    if (exact !== undefined && exact > 0) return exact;

    const maxOffset = Math.floor(toleranceSec);
    for (let d = 1; d <= maxOffset; d++) {
      const before = this.oneSecBars.get(targetSec - d);
      if (before !== undefined && before > 0) return before;
      const after = this.oneSecBars.get(targetSec + d);
      if (after !== undefined && after > 0) return after;
    }
    return null;
  }

  /**
   * Recent spot log-return over lookbackSec for momentum firewall TAGGING ONLY.
   * Per Strategy v2.1/v2.2: drift = 0, momentum NEVER enters the probability model.
   */
  public getRecentLogReturn(lookbackSec: number): number | null {
    if (this.lastProcessedSec === null || this.lastAcceptedPrice === null) return null;
    const targetSec = this.lastProcessedSec - lookbackSec;
    const pastPrice =
      this.oneSecBars.get(targetSec) ??
      this.oneSecBars.get(targetSec - 1) ??
      this.oneSecBars.get(targetSec + 1);
    if (pastPrice === undefined || pastPrice <= 0) return null;
    return Math.log(this.lastAcceptedPrice / pastPrice);
  }
}
