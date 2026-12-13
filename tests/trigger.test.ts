import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateMomentumFirewallActivation,
  TriggerEngine,
} from '../src/engine/trigger.ts';
import { normalizeYesOrderbook } from '../src/math/orderbook.ts';
import { computeFullProbabilities, createPriorFusionParams } from '../src/math/probability.ts';

function makeGoodBook(midUp = 0.55) {
  return normalizeYesOrderbook({
    marketId: 'm1',
    version: 1,
    updateTimestampMs: 1_700_000_000_000,
    localRecvMs: 1_700_000_000_050,
    asks: [[Number((midUp + 0.005).toFixed(4)), 200]],
    bids: [[Number((midUp - 0.005).toFixed(4)), 200]],
  });
}

describe('Trigger Engine, Exclusion Shadows & Momentum Firewall', () => {
  it('Only evaluates within remaining 90-210s and locks primary on first touch per round', () => {
    const trig = new TriggerEngine();
    const book = makeGoodBook(0.5);
    const fusion = createPriorFusionParams();
    fusion.gamma = 0.6;
    // Positive move => net_edge > 2% on UP while |deltaLogit| <= 0.65
    const prob = computeFullProbabilities({
      st: 100_055,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 150,
      mU: book.up.mid!,
      mD: book.down.mid!,
      fusion,
    });
    assert.ok(Math.abs(prob.deltaLogitUp) <= 0.65);

    const baseInput = {
      roundId: 'r1',
      marketId: 'm1',
      nowMs: 1_700_000_000_100,
      book,
      prob,
      breakers: {
        basisDeviationTripped: false,
        perpSpotTripped: false,
        anyTripped: false,
        basisDevBps: 0.5,
        basisInnovationBps: 0.5,
        perpSpotSpreadBps: 1.0,
      },
      coldStart: false,
      tradingOpen: true,
      feeRate: 0.02,
      syncLagMs: 100,
      activeSyncGateMs: 2000,
      sigmaEff: 0.001,
      spotRet10s: 0.0001,
      spotRet30s: 0.0001,
      momentumFirewallEnabled: false,
    };

    // Outside window: 220s & 80s -> NO signals
    assert.equal(trig.evaluate({ ...baseInput, remainingSec: 220 }).emittedSignals.length, 0);
    assert.equal(trig.evaluate({ ...baseInput, remainingSec: 80 }).emittedSignals.length, 0);

    // Inside window: fires PRIMARY_500MS + 4 latency shadows + threshold shadows
    const first = trig.evaluate({ ...baseInput, remainingSec: 150 });
    const tracks = first.emittedSignals.map((s) => s.track);
    assert.ok(tracks.includes('PRIMARY_500MS'));
    assert.ok(tracks.includes('SHADOW_LAT_0MS'));
    assert.ok(tracks.includes('SHADOW_LAT_200MS'));
    assert.ok(tracks.includes('SHADOW_LAT_800MS'));
    assert.ok(tracks.includes('SHADOW_LAT_1500MS'));
    assert.ok(tracks.includes('SHADOW_EDGE_1PCT'));

    // Second tick in same round MUST NOT emit another PRIMARY_500MS (一轮首触锁定)
    const second = trig.evaluate({ ...baseInput, nowMs: baseInput.nowMs + 1000, remainingSec: 149 });
    assert.equal(
      second.emittedSignals.filter((s) => s.track === 'PRIMARY_500MS').length,
      0,
    );
  });

  it('Records mandatory SHADOW_EXCLUDED with ALL violated exclusion reasons', () => {
    const trig = new TriggerEngine();
    // Wide spread (6c > 3c) AND low depth ($10 < $25) AND basis breaker tripped
    const badBook = normalizeYesOrderbook({
      marketId: 'm2',
      version: 1,
      updateTimestampMs: 1_700_000_000_000,
      localRecvMs: 1_700_000_000_050,
      asks: [[0.53, 15]], // depth = 0.53 * 15 = $7.95 < $25
      bids: [[0.47, 15]], // spread = 0.06 > 0.03
    });
    const fusion = createPriorFusionParams();
    fusion.gamma = 0.8;
    const prob = computeFullProbabilities({
      st: 100_090,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 120,
      mU: badBook.up.mid!,
      mD: badBook.down.mid!,
      fusion,
    });

    const dec = trig.evaluate({
      roundId: 'r_excl',
      marketId: 'm2',
      nowMs: 1_700_000_000_100,
      remainingSec: 120,
      book: badBook,
      prob,
      breakers: {
        basisDeviationTripped: true,
        perpSpotTripped: true,
        anyTripped: true,
        basisDevBps: 7,
        basisInnovationBps: 7,
        perpSpotSpreadBps: 14,
      },
      coldStart: false,
      tradingOpen: true,
      feeRate: 0.02,
      syncLagMs: 2500, // > 2000ms cap
      activeSyncGateMs: 2000,
      sigmaEff: 0.001,
      spotRet10s: 0,
      spotRet30s: 0,
      momentumFirewallEnabled: false,
    });

    assert.equal(dec.emittedSignals.length, 1);
    const sig = dec.emittedSignals[0]!;
    assert.equal(sig.track, 'SHADOW_EXCLUDED');
    assert.equal(sig.excluded, true);
    assert.equal(sig.isPrimary, false);
    assert.ok(sig.exclusionReasons.includes('BASIS_DEVIATION_BREAKER'));
    assert.ok(sig.exclusionReasons.includes('PERP_SPOT_SPREAD_BREAKER'));
    assert.ok(sig.exclusionReasons.includes('SPREAD_TOO_WIDE'));
    assert.ok(sig.exclusionReasons.includes('INSUFFICIENT_DEPTH'));
    assert.ok(sig.exclusionReasons.includes('SYNC_GATE_EXCEEDED'));
  });

  it('Momentum firewall stays tag-only until n_tagged >= 50 AND diff >= 1¢ ($0.01)', () => {
    // 49 tagged samples with 3c worse PnL -> NOT enabled yet
    const trades49 = [
      ...Array.from({ length: 49 }, () => ({
        momentumTagged: true,
        pnlPrimary: -0.02,
        fillFraction: 1,
      })),
      ...Array.from({ length: 60 }, () => ({
        momentumTagged: false,
        pnlPrimary: 0.01,
        fillFraction: 1,
      })),
    ];
    assert.equal(evaluateMomentumFirewallActivation(trades49).shouldEnable, false);

    // 50 tagged samples with only 0.5c diff -> NOT enabled yet
    const tradesSmallDiff = [
      ...Array.from({ length: 50 }, () => ({
        momentumTagged: true,
        pnlPrimary: 0.005,
        fillFraction: 1,
      })),
      ...Array.from({ length: 50 }, () => ({
        momentumTagged: false,
        pnlPrimary: 0.01,
        fillFraction: 1,
      })),
    ];
    assert.equal(evaluateMomentumFirewallActivation(tradesSmallDiff).shouldEnable, false);

    // 50 tagged samples with 1.5c diff -> ENABLED!
    const tradesReady = [
      ...Array.from({ length: 50 }, () => ({
        momentumTagged: true,
        pnlPrimary: -0.005,
        fillFraction: 1,
      })),
      ...Array.from({ length: 50 }, () => ({
        momentumTagged: false,
        pnlPrimary: 0.01,
        fillFraction: 1,
      })),
    ];
    const stats = evaluateMomentumFirewallActivation(tradesReady);
    assert.equal(stats.shouldEnable, true);
    assert.ok((stats.diffUsd ?? 0) >= 0.01);
  });
});
