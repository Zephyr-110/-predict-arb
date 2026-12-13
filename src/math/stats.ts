/**
 * Core statistical, probability, and numerical utility functions.
 */

export function clip(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Complementary error function erfc(x) via Numerical Recipes Chebyshev approximation.
 * Max fractional error < 1.2e-7 across all real x.
 */
export function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) {
    return z > 0 ? 1 : 0;
  }
  return 0.5 * erfc(-z / Math.SQRT2);
}

export function logit(p: number, eps = 1e-6): number {
  const clamped = clip(p, eps, 1 - eps);
  return Math.log(clamped / (1 - clamped));
}

export function logistic(x: number): number {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

export function logLoss(y: number, p: number, eps = 1e-6): number {
  const pc = clip(p, eps, 1 - eps);
  return -(y * Math.log(pc) + (1 - y) * Math.log(1 - pc));
}

export function brierScore(y: number, p: number): number {
  const diff = y - p;
  return diff * diff;
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
  }
  return sum / values.length;
}

export function sampleVariance(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN;
  const m = mean(values);
  let acc = 0;
  for (let i = 0; i < values.length; i++) {
    const d = values[i]! - m;
    acc += d * d;
  }
  return acc / (values.length - 1);
}

export function sampleStd(values: readonly number[]): number {
  return Math.sqrt(sampleVariance(values));
}

export function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedQ = clip(q, 0, 1);
  const pos = (sorted.length - 1) * clampedQ;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const w = pos - lo;
  return sorted[lo]! * (1 - w) + sorted[hi]! * w;
}

export interface SeededRng {
  next(): number;
  nextInt(maxExclusive: number): number;
  nextGaussian(): number;
}

/**
 * Deterministic Mulberry32 PRNG for reproducible bootstrap & simulation runs.
 */
export function createRng(seed: number): SeededRng {
  let state = seed >>> 0;
  let spareGaussian: number | null = null;

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    next,
    nextInt(maxExclusive: number): number {
      return Math.floor(next() * maxExclusive);
    },
    nextGaussian(): number {
      if (spareGaussian !== null) {
        const val = spareGaussian;
        spareGaussian = null;
        return val;
      }
      let u1 = next();
      while (u1 <= 1e-12) u1 = next();
      const u2 = next();
      const mag = Math.sqrt(-2 * Math.log(u1));
      const angle = 2 * Math.PI * u2;
      spareGaussian = mag * Math.sin(angle);
      return mag * Math.cos(angle);
    },
  };
}
