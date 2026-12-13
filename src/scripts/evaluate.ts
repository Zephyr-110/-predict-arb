import {
  evaluateDecisionGates,
  formatDecisionReportMarkdown,
} from '../analytics/decisionGates.ts';
import { runDailyWalkForwardFreeze } from '../analytics/walkForward.ts';
import { loadDotEnv } from '../config/envLoader.ts';
import { loadRuntimeConfig } from '../config/specV21.ts';
import { StrategyStore } from '../storage/store.ts';

loadDotEnv();

function getArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

function main(): void {
  const cfg = loadRuntimeConfig();
  const dbPath = getArg('--db=') ?? cfg.dbPath;
  const freezeDay = getArg('--freeze-day=');
  const asJson = process.argv.includes('--json');

  const store = new StrategyStore(dbPath, { flatPayoutPrimary: cfg.flatPayoutPrimary });
  try {
    if (freezeDay) {
      const frozen = runDailyWalkForwardFreeze(store, freezeDay, Date.now());
      console.error(
        `[WALK-FORWARD] Frozen params for ${freezeDay}: alpha=${frozen.fusion.alpha.toFixed(4)}, gamma=${frozen.fusion.gamma.toFixed(4)}, syncGate=${frozen.record.syncGateMs}ms`,
      );
    }

    const report = evaluateDecisionGates(store);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDecisionReportMarkdown(report));
    }
  } finally {
    store.close();
  }
}

main();
