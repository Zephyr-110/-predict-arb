import { unlinkSync } from 'node:fs';
import {
  evaluateDecisionGates,
  formatDecisionReportMarkdown,
} from '../analytics/decisionGates.ts';
import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { runSyntheticSimulation } from '../engine/syntheticSim.ts';
import { StrategyStore } from '../storage/store.ts';

function getNumArg(prefix: string, fallback: number): number {
  const raw = process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function main(): void {
  const days = getNumArg('--days=', 22);
  const roundsPerDay = getNumArg('--rounds=', 24);
  const seed = getNumArg('--seed=', 20261213);
  const dbPath =
    process.argv.find((a) => a.startsWith('--db='))?.slice('--db='.length) ??
    './data/sim_v21.sqlite';

  if (dbPath !== ':memory:') {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(`${dbPath}${suffix}`);
      } catch {
        // ignore if absent
      }
    }
  }

  console.log(
    `Running deterministic Strategy v${STRATEGY_SPEC_V2_1.version} simulation: ${days} days x ${roundsPerDay} rounds/day (seed=${seed})...`,
  );
  const t0 = Date.now();
  const store = new StrategyStore(dbPath);
  try {
    const sim = runSyntheticSimulation(store, {
      days,
      roundsPerDay,
      seed,
    });
    const report = evaluateDecisionGates(store, { bootstrapReplicates: 1000, bootstrapSeed: seed });
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(`Simulation completed: ${sim.totalRounds} rounds in ${elapsedSec}s -> ${dbPath}\n`);
    console.log(formatDecisionReportMarkdown(report));
  } finally {
    store.close();
  }
}

main();
