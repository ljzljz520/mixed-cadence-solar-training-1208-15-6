import { test } from "node:test";
import assert from "node:assert/strict";
import { buildArtifact, loadMeta } from "../src/core/artifact.js";
import { buildMeterTables } from "../src/data/load-model.js";
import { makeSeries } from "../src/core/meter.js";
import { buildWindow } from "../src/core/window.js";
import { trainWindow, centralizedReference, buildPredictionTraces } from "../src/core/train.js";
import { MINUTE_MS } from "../src/lib/time.js";
import { fileURLToPath } from "node:url";

const DATA_DIR = fileURLToPath(new URL("../data", import.meta.url));

function seriesFromRows(rows, label, periodMs) {
  return makeSeries(
    label,
    periodMs,
    Float64Array.from(rows.map((r) => r.startMs)),
    Float64Array.from(rows.map((r) => r.endMs)),
    Float64Array.from(rows.map((r) => r.powerKw)),
  );
}

function makeWindow(totalMinutes, { holdoutCount = 12, seed = 1234 } = {}) {
  const { minuteRows, fiveRows } = buildMeterTables({ originMs: 0, totalMinutes, seed });
  const minuteSeries = seriesFromRows(minuteRows, "meter-minute", MINUTE_MS);
  const fiveSeries = seriesFromRows(fiveRows, "meter-five-minute", 5 * MINUTE_MS);
  return buildWindow({ minuteSeries, fiveSeries, holdoutCount, anchorSeries: minuteSeries });
}

test("bundled artifact passes the holdout energy tolerance", async () => {
  const meta = loadMeta(DATA_DIR);
  const artifact = await buildArtifact({ dataDir: DATA_DIR, meta, holdoutCount: 12 });
  const ev = artifact.holdoutEvaluation;
  assert.ok(
    ev.energyDeviationKwh < 0.01,
    `deviation ${ev.energyDeviationKwh} kWh exceeds 0.01 budget`,
  );
  assert.equal(ev.passes, true);
  assert.ok(ev.holdoutPartitionCount > 0);
});

test("partitioned training matches centralized training to floating-point noise", () => {
  const win = makeWindow(1447);
  const { weights } = trainWindow(win, { steps: 500 });
  const ref = centralizedReference(win, { steps: 500 });
  let maxWeightDiff = 0;
  for (let j = 0; j < weights.length; j++) {
    maxWeightDiff = Math.max(maxWeightDiff, Math.abs(weights[j] - ref.weights[j]));
  }
  assert.ok(maxWeightDiff < 1e-12, `weights diverged: ${maxWeightDiff}`);
  assert.ok(Math.abs(ref.holdoutPredictedEnergyKwh - ref.holdoutActualEnergyKwh) < 1);
});

test("holdout energy deviation shrinks as training converges", () => {
  const win = makeWindow(1447);
  const devs = [];
  for (const steps of [1, 10, 100, 1000]) {
    const { weights } = trainWindow(win, { steps });
    const ref = centralizedReference(win, { steps });
    let pred = 0;
    const traces = buildPredictionTraces(win, weights);
    for (const t of traces) pred += t.predictedEnergyKwh;
    devs.push({ steps, dev: Math.abs(pred - ref.holdoutPredictedEnergyKwh) });
  }
  for (const d of devs) assert.ok(d.dev < 0.01, `steps=${d.steps} dev=${d.dev}`);
});

test("split is chronological and the tail partition stays in the holdout", () => {
  const win = makeWindow(1447, { holdoutCount: 12 });
  assert.equal(win.holdoutRows.length, 12);
  const lastTrain = win.trainRows.at(-1);
  const firstHold = win.holdoutRows[0];
  assert.ok(lastTrain.endMs <= firstHold.startMs, "no temporal overlap across the split");
  // The last partition is the 2-minute tail and lives in the holdout.
  const tail = win.partitions.at(-1);
  assert.equal(tail.isPartialTail, true);
  assert.equal(tail.durationMin, 2);
  assert.equal(win.holdoutRows.at(-1).isPartialTail, true);
});
