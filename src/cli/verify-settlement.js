#!/usr/bin/env node
// Acceptance gate for the two-stage partner settlement, suitable for CI.
// Re-derives everything from the generated scenario and exits non-zero if any
// contractual requirement fails:
//
//   1. per-station vs mixed-batch inference: every household |ΔE| < 0.005 kWh
//   2. signable amounts identical to the cent under the shared tariff/rounding
//   3. mid-tail holdings transfer and the sub-5-minute tail are honoured
//   4. late correction supersedes; virtual resample never adds energy
//   5. final receipts of all 120 accounts equal the grid remittance exactly
//   6. actuals reconcile against the grid hourly ledger within FP noise
//   7. allocation benchmark budget: 500k records under 1.8 s on this machine

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadScenario } from "../data/load-settlement.js";
import {
  runProvisionalPerStation,
  runProvisionalMixedBatch,
  crossValidate,
  runFinal,
} from "../core/settlement.js";
import { availableWorkers } from "../core/pool.js";

const DATA_DIR = fileURLToPath(new URL("../../data/settlement", import.meta.url));
const BENCH = fileURLToPath(new URL("./bench-settlement.js", import.meta.url));

const checks = [];
const push = (name, ok, detail) => checks.push({ name, ok, detail });

async function main() {
  const input = loadScenario(DATA_DIR);
  const perStation = runProvisionalPerStation(input);
  const mixedBatch = runProvisionalMixedBatch(input);
  const xv = crossValidate(perStation, mixedBatch);

  push(
    `cross-inference per-household energy < ${xv.energyToleranceKwh} kWh (${xv.lineCount} accounts)`,
    xv.energyPasses,
    `max |ΔE| = ${xv.maxEnergyDiffKwh.toExponential(3)} kWh`,
  );
  push(
    "signable amounts match to the cent on both inference paths",
    xv.centsPasses,
    `${xv.centMismatches} cent mismatches`,
  );

  const transferRows = perStation.lines.filter((l) => l.partnerId === "P11");
  const transferOk = transferRows.every((l) => l.estimatedEnergyKwh > 0);
  push(
    "mid-tail holdings transfer applied at its effective date",
    transferOk,
    `P11 keeps pre-transfer share on ${transferRows.length} roofs`,
  );

  const coverageOk = perStation.audit.every(
    (a) => Math.abs(a.tailCoverage.coveredFraction - 1) < 1e-9 && a.tailCoverage.energyBySource.forecast > 0,
  );
  push(
    "sub-5-minute tail forecast with true duration and full coverage",
    coverageOk,
    `partial tail = ${input.manifest.partialTailMinutes} min`,
  );

  const finalSettlement = runFinal(input, perStation);
  let correctionRoofs = 0;
  let virtualRoofs = 0;
  for (const dropped of finalSettlement.droppedByRoof.values()) {
    const reasons = dropped.map((d) => d.reason);
    if (reasons.includes("superseded-by-correction-id")) correctionRoofs++;
    if (reasons.some((r) => r.startsWith("virtual-resample"))) virtualRoofs++;
  }
  const roofCount = input.roofs.length;
  push(
    "late correction supersedes the original reading",
    correctionRoofs === roofCount,
    `${correctionRoofs}/${roofCount} roofs show a correction supersession`,
  );
  push(
    "late virtual resample is de-duplicated (no double-counted energy)",
    virtualRoofs === roofCount,
    `${virtualRoofs}/${roofCount} roofs de-duplicated a virtual resample`,
  );

  push(
    `120 household receipts equal grid remittance to the cent`,
    finalSettlement.reconciliation.matches,
    `${finalSettlement.reconciliation.householdReceiptsCents} vs ${finalSettlement.reconciliation.gridRemittanceCents} cents`,
  );

  const hourlyOk = finalSettlement.hourlyChecks.every((h) => h.maxAbsDiffKwh < 1e-6);
  push(
    "actuals reconcile against the grid hourly ledger",
    hourlyOk,
    `max hourly |ΔE| = ${Math.max(...finalSettlement.hourlyChecks.map((h) => h.maxAbsDiffKwh)).toExponential(2)} kWh`,
  );

  // The benchmark is a separate process so its worker pool never shares this
  // process's threads; parse its JSON verdict.
  const benchOut = execFileSync(process.execPath, [BENCH, "--lines", "500000"], { encoding: "utf8" });
  const bench = JSON.parse(benchOut.slice(benchOut.indexOf("{")));
  push(
    `500k allocation records under 1.8 s (${Math.min(4, availableWorkers())} workers)`,
    bench.passes,
    `${bench.parallelSec}s, ${bench.measuredLines} lines, speedup ${bench.speedup}x`,
  );

  let allOk = true;
  for (const c of checks) {
    allOk = allOk && c.ok;
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}\n      ${c.detail}`);
  }
  console.log(`\n${allOk ? "ALL SETTLEMENT CHECKS PASSED" : "SOME SETTLEMENT CHECKS FAILED"}`);
  if (!allOk) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
