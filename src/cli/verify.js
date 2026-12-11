#!/usr/bin/env node
// Acceptance verification, suitable for CI. Re-derives everything from the raw
// CSVs (not the cached window.json) and exits non-zero if a requirement fails:
//
//   1. the two sampling periods align on every partition (energy equality),
//   2. the trailing sub-5-minute block is its own partition,
//   3. the hold-out predicted energy matches the centralized training reference
//      to better than 0.01 kWh.

import { fileURLToPath } from "node:url";
import { buildArtifact, loadMeta } from "../core/artifact.js";

const DATA_DIR = fileURLToPath(new URL("../../data", import.meta.url));

async function main() {
  const meta = loadMeta(DATA_DIR);
  const artifact = await buildArtifact({ dataDir: DATA_DIR, meta, holdoutCount: 12 });

  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, ok, detail });

  push(
    "sampling periods align (max per-partition |ΔE|)",
    artifact.alignment.maxAbsEnergyDiffKwh < 1e-6,
    `${artifact.alignment.maxAbsEnergyDiffKwh.toExponential(3)} kWh < 1e-6`,
  );

  const tail = artifact.tailPartitions;
  push(
    "trailing sub-5-minute block kept separate",
    tail.length >= 1 && tail.every((t) => t.durationMin < 5 && t.durationMin > 0),
    tail.map((t) => `${t.durationMin} min @ ${t.startUtc}`).join(", ") || "none",
  );

  const ev = artifact.holdoutEvaluation;
  push(
    "hold-out predicted energy vs centralized reference < 0.01 kWh",
    ev.energyDeviationKwh < 0.01,
    `${ev.energyDeviationKwh.toExponential(3)} kWh (partitioned ${ev.partitionedPredictedEnergyKwh.toFixed(6)}, centralized ${ev.centralizedReferenceEnergyKwh.toFixed(6)})`,
  );

  let allOk = true;
  for (const c of checks) {
    allOk = allOk && c.ok;
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}\n      ${c.detail}`);
  }
  console.log(`\n${allOk ? "ALL CHECKS PASSED" : "SOME CHECKS FAILED"}`);
  if (!allOk) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
