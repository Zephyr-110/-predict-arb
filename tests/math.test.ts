import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BasisEstimator } from '../src/math/basis.ts';
import {
  computeEntryCost0,
  computeTakerFeePerShare,
  computeTradePnl,
  normalizeSeparateOrderbooks,
  normalizeYesOrderbook,
  simulateIocFill,
} from '../src/math/orderbook.ts';
import {
  computeFullProbabilities,
  computeGaussHermiteUpProb,
  createPriorFusionParams,
  devigMidpoints,
  TwoTierFlatRateEstimator,
} from '../src/math/probability.ts';
import { logistic, logit, normalCdf } from '../src/math/stats.ts';
import { SpotVolatilityEngine } from '../src/math/volatility.ts';

describe('Math & Probability Model v2.1', () => {
  it('Gauss-Hermite 3-point volatility mixture is symmetric at S_t = S_0 and flattens tails', () => {
    const atMoney = computeGaussHermiteUpProb(100_000, 100_000, 0.001, 0.2, 180);
    assert.ok(Math.abs(atMoney.pContUp - 0.5) < 1e-7);

    // Symmetry: flipping S_t/S_0 <-> S_0/S_t flips p <-> 1-p
    const up = computeGaussHermiteUpProb(100_150, 100_000, 0.001, 0.25, 120);
    const dn = computeGaussHermiteUpProb(100_000 / 1.0015, 100_000, 0.001, 0.25, 120);
    assert.ok(Math.abs(up.pContUp + dn.pContUp - 1) < 1e-6);

    // Higher s_sigma produces heavier tails (pulls extreme probabilities slightly toward 0.5)
    const lowUncertainty = computeGaussHermiteUpProb(100_250, 100_000, 0.001, 0.1, 120);
    const highUncertainty = computeGaussHermiteUpProb(100_250, 100_000, 0.001, 0.25, 120);
    assert.ok(highUncertainty.pContUp < lowUncertainty.pContUp);
    assert.ok(lowUncertainty.pContUp < normalCdf(lowUncertainty.zScoreCenter));
  });

  it('De-vigging m_U* = 0.5 + (m_U - m_D)/2 removes symmetric overround', () => {
    const { mUStar, mDStar } = devigMidpoints(0.62, 0.42); // sum = 1.04 (4% vig)
    assert.ok(Math.abs(mUStar - 0.6) < 1e-12);
    assert.ok(Math.abs(mDStar - 0.4) < 1e-12);
  });

  it('Two-tier Beta(0.5, 99.5) flat rate starts at 0.005 and updates tiers independently', () => {
    const est = new TwoTierFlatRateEstimator();
    assert.ok(Math.abs(est.getRate(0.1).pFlat - 0.005) < 1e-12);
    assert.ok(Math.abs(est.getRate(1.2).pFlat - 0.005) < 1e-12);
    assert.equal(est.classifyTier(0.5), 'NEAR');
    assert.equal(est.classifyTier(0.51), 'FAR');

    est.update('NEAR', true, 1);
    assert.ok(est.getRateForTier('NEAR') > 0.01);
    assert.ok(Math.abs(est.getRateForTier('FAR') - 0.005) < 1e-12);
  });

  it('Market fusion formula matches exact equation and aligns with flatPayoutPrimary=0.5 default (v2.2-prelaunch)', () => {
    const fusion = createPriorFusionParams();
    fusion.alpha = 0;
    fusion.gamma = 0;
    const out = computeFullProbabilities({
      st: 100_120,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 120,
      mU: 0.58,
      mD: 0.44, // m_U* = 0.57
      fusion,
    });
    assert.ok(Math.abs(out.mUStar - 0.57) < 1e-12);
    assert.ok(Math.abs(out.qUp - 0.57) < 1e-9);
    // v2.2-prelaunch default flatPayoutPrimary=0.5 => (1 - 0.005) * q_UP + 0.5 * 0.005
    assert.ok(Math.abs(out.pFinalUp - (0.995 * 0.57 + 0.0025)) < 1e-9);
    assert.ok(Math.abs(out.pFinalUpFlat05 - (0.995 * 0.57 + 0.0025)) < 1e-9);

    // Explicit legacy flatPayoutPrimary=0 => (1 - 0.005) * q_UP
    const outFlat0 = computeFullProbabilities({
      st: 100_120,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 120,
      mU: 0.58,
      mD: 0.44,
      fusion,
      flatPayoutPrimary: 0,
    });
    assert.ok(Math.abs(outFlat0.pFinalUp - 0.995 * 0.57) < 1e-9);

    // Non-zero alpha & gamma exact check
    fusion.alpha = 0.05;
    fusion.gamma = 0.3;
    const out2 = computeFullProbabilities({
      st: 100_120,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 120,
      mU: 0.58,
      mD: 0.44,
      fusion,
    });
    const expectedQ = logistic(0.05 + logit(0.57) + 0.3 * (logit(out2.pContUp) - logit(0.57)));
    assert.ok(Math.abs(out2.qUp - expectedQ) < 1e-12);
  });

  it('Basis EWMA updates ONLY on strictly newer oracle prints and trips 5bps / 10bps breakers', () => {
    const basis = new BasisEstimator();
    // Initial oracle print: +2 bps basis
    assert.equal(basis.onOraclePrint(100_020, 1_000_000, 100_000), true);
    const ewma1 = basis.getState().basisEwma;
    assert.ok(Math.abs(ewma1 - Math.log(100_020 / 100_000)) < 1e-12);

    // Same timestamp MUST be ignored (仅预言机新打印时更新)
    assert.equal(basis.onOraclePrint(100_500, 1_000_000, 100_000), false);
    assert.equal(basis.getState().basisEwma, ewma1);

    // New print after exactly 1 half-life (60s): 50% old + 50% new (+4 bps)
    assert.equal(basis.onOraclePrint(100_040, 1_060_000, 100_000), true);
    const b2 = Math.log(100_040 / 100_000);
    assert.ok(Math.abs(basis.getState().basisEwma - (0.5 * ewma1 + 0.5 * b2)) < 1e-12);
    assert.equal(basis.evaluateBreakers(100_000, 100_050).anyTripped, false);

    // Perp/Spot spread > 10 bps trips perpSpotTripped
    const brPerp = basis.evaluateBreakers(100_000, 100_120);
    assert.equal(brPerp.perpSpotTripped, true);
    assert.equal(brPerp.basisDeviationTripped, false);

    // Sudden +12 bps oracle basis shock trips basisDeviationTripped (> 5 bps)
    assert.equal(basis.onOraclePrint(100_150, 1_070_000, 100_000), true);
    const brBasis = basis.evaluateBreakers(100_000, 100_010);
    assert.equal(brBasis.basisDeviationTripped, true);
    assert.equal(brBasis.anyTripped, true);
  });

  it('Volatility engine enforces 60m cold start, bad-tick filtering, and sigma_eff/s_sigma bounds', () => {
    const vol = new SpotVolatilityEngine();
    let price = 100_000;
    const t0 = 1_700_000_000_000;

    // Feed 59 minutes -> MUST remain in cold start
    for (let s = 0; s <= 59 * 60; s++) {
      // Deterministic alternating small moves
      const step = s % 2 === 0 ? 0.00012 : -0.0001;
      price *= Math.exp(step);
      vol.onSpotTick({ price, tsMs: t0 + s * 1000, bid: price - 0.5, ask: price + 0.5 });
    }
    assert.equal(vol.getSnapshot().coldStart, true);

    // Inject unconfirmed 5% single-tick glitch -> filtered out!
    const badAccepted = vol.onSpotTick({
      price: price * 1.05,
      tsMs: t0 + (59 * 60 + 1) * 1000,
    });
    assert.equal(badAccepted, false);
    assert.ok(vol.getSnapshot().badTicksFiltered >= 1);

    // Inject inverted bid/ask quote -> filtered out!
    assert.equal(
      vol.onSpotTick({ price, tsMs: t0 + (59 * 60 + 2) * 1000, bid: price + 1, ask: price - 1 }),
      false,
    );

    // Complete minute 60 -> exits cold start!
    for (let s = 59 * 60 + 1; s <= 60 * 60 + 5; s++) {
      const step = s % 2 === 0 ? 0.00012 : -0.0001;
      price *= Math.exp(step);
      vol.onSpotTick({ price, tsMs: t0 + s * 1000, bid: price - 0.5, ask: price + 0.5 });
    }
    const snap = vol.getSnapshot();
    assert.equal(snap.coldStart, false);
    assert.equal(snap.ready, true);
    assert.ok(snap.sigmaEff >= 0.0003 && snap.sigmaEff <= 0.005);
    assert.ok(snap.sSigma >= 0.1 && snap.sSigma <= 0.25);
  });

  it('Orderbook mapping, cost0 fee formula, L2 IOC partial fill, and Flat Y=0 vs Y=0.5 PnL', () => {
    const book = normalizeYesOrderbook({
      marketId: '123',
      version: 1,
      updateTimestampMs: 1000,
      localRecvMs: 1010,
      asks: [
        [0.62, 50],
        [0.63, 100],
      ],
      bids: [
        [0.6, 80],
        [0.59, 120],
      ],
    });
    // UP best ask 0.62, best bid 0.60 => DOWN best ask = 1 - 0.60 = 0.40, DOWN best bid = 1 - 0.62 = 0.38
    assert.equal(book.up.bestAsk, 0.62);
    assert.equal(book.down.bestAsk, 0.4);
    assert.equal(book.down.bestBid, 0.38);
    assert.ok(Math.abs((book.mUStar ?? 0) - 0.61) < 1e-9);

    // Fee formula: 0.02 * min(p, 1-p)
    assert.ok(Math.abs(computeTakerFeePerShare(0.62, 0.02) - 0.02 * 0.38) < 1e-12);
    assert.ok(Math.abs(computeTakerFeePerShare(0.38, 0.02) - 0.02 * 0.38) < 1e-12);

    // Entry cost0 for q=1 at ask 0.62
    const c0 = computeEntryCost0(book.up.asks, 1, 0.02);
    assert.equal(c0.canFillFull, true);
    assert.ok(Math.abs((c0.cost0 ?? 0) - (0.62 + 0.02 * 0.38)) < 1e-12);

    // IOC partial fill when t0+Δt book only has 0.4 shares at <= limit 0.62
    const ioc = simulateIocFill(
      [
        [0.62, 0.4],
        [0.63, 100],
      ],
      0.62,
      1,
      0.02,
    );
    assert.ok(Math.abs(ioc.fillFraction - 0.4) < 1e-12);
    assert.ok(Math.abs((ioc.costFill ?? 0) - (0.62 + 0.02 * 0.38)) < 1e-12);

    // PnL on UP win, DOWN loss, and FLAT (Y=0 locked v2.1 vs Y=0.5 shadow)
    const pnlWin = computeTradePnl(ioc.fillFraction, ioc.costFill, 'UP', 'UP', 0);
    const pnlFlat0 = computeTradePnl(ioc.fillFraction, ioc.costFill, 'FLAT', 'UP', 0);
    const pnlFlat05 = computeTradePnl(ioc.fillFraction, ioc.costFill, 'FLAT', 'UP', 0.5);
    assert.ok(Math.abs(pnlWin - 0.4 * (1 - ioc.costFill!)) < 1e-12);
    assert.ok(Math.abs(pnlFlat0 - 0.4 * (0 - ioc.costFill!)) < 1e-12);
    assert.ok(Math.abs(pnlFlat05 - 0.4 * (0.5 - ioc.costFill!)) < 1e-12);

    // Separate books with vig
    const sep = normalizeSeparateOrderbooks({
      marketId: 'sep',
      version: 1,
      updateTimestampMs: 1000,
      localRecvMs: 1000,
      upAsks: [[0.55, 100]],
      upBids: [[0.53, 100]],
      downAsks: [[0.49, 100]],
      downBids: [[0.47, 100]],
    });
    // mU = 0.54, mD = 0.48 => mU* = 0.5 + (0.54 - 0.48)/2 = 0.53
    assert.ok(Math.abs((sep.mUStar ?? 0) - 0.53) < 1e-12);
  });
});
