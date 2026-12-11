#!/usr/bin/env node
// Build data/window.json: the window, its hold-out forecast traces, and the
// alignment audit, ready for the web viewer.

import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildArtifact, loadMeta } from "../core/artifact.js";

const DATA_DIR = fileURLToPath(new URL("../../data", import.meta.url));
const OUT = `${DATA_DIR}/window.json`;

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  const v = process.argv[at + 1];
  return v === undefined ? fallback : v;
}

async function main() {
  const meta = loadMeta(DATA_DIR);
  const holdoutCount = Number(arg("holdout", 12));
  const steps = Number(arg("steps", 3000));
  const lr = Number(arg("lr", 0.35));

  const artifact = await buildArtifact({ dataDir: DATA_DIR, meta, holdoutCount, steps, lr });
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(OUT, JSON.stringify(artifact, null, 2) + "\n");

  const ev = artifact.holdoutEvaluation;
  console.log(`wrote ${OUT}`);
  console.log(`partitions: ${artifact.window.partitionCount} (train ${artifact.window.trainRowCount}, holdout ${artifact.window.holdoutRowCount})`);
  console.log(`tail partitions kept separate: ${artifact.tailPartitions.length}`);
  console.log(`alignment max |ΔE|: ${artifact.alignment.maxAbsEnergyDiffKwh.toExponential(3)} kWh`);
  console.log(
    `holdout energy: partitioned ${ev.partitionedPredictedEnergyKwh.toFixed(6)} kWh vs centralized ` +
      `${ev.centralizedReferenceEnergyKwh.toFixed(6)} kWh -> deviation ${ev.energyDeviationKwh.toExponential(3)} kWh ` +
      `(${ev.passes ? "PASS" : "FAIL"} < ${ev.toleranceKwh})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
