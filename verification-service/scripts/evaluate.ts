import * as fs from 'fs';
import * as path from 'path';
import { validateRiskConfig } from '../src/common/config/risk-config.provider';
import { runEvaluationHarness } from '../src/domain/risk/evaluation-harness';

function main(): void {
  const cfgPath = path.resolve(process.cwd(), 'config/risk-config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as unknown;
  const config = validateRiskConfig(raw);

  const report = runEvaluationHarness(config);

  if (report.warning) {
    console.warn(report.warning);
  }

  console.log('\n=== Verification Risk Engine Evaluation Matrix ===');
  console.log(
    `Total: ${report.totalScenarios} | Honest: ${report.honestCount} | Cheat: ${report.cheatCount} | Real GPX: ${report.realGpxCount}`,
  );
  console.log('Confusion matrix (rows = ground truth, cols = predicted level):');
  console.table({
    honest: report.matrix.honest,
    cheat: report.matrix.cheat,
  });
  console.log(
    `False positive rate (honest >= medium): ${report.falsePositiveRatePct}% (target <= 2%, high == 0%)`,
  );
  console.log(
    `Detection rate (cheat >= medium):       ${report.detectionRatePct}% (target == 100%)`,
  );

  if (report.misses.length > 0) {
    console.log('\nMisses:');
    for (const miss of report.misses) {
      console.log(
        ` - ${miss.name} [${miss.expectedLabel} -> ${miss.actualLevel}, score=${miss.riskScore}]: ${miss.signals
          .map((s) => `${s.code}(${s.weight})`)
          .join(', ')}`,
      );
    }
  }

  if (!report.targetsPassed) {
    console.error('\nEvaluation targets NOT met.');
    process.exit(1);
  }
  console.log('\nAll evaluation targets met.');
}

main();
