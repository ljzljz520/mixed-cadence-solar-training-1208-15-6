#!/usr/bin/env node
// Performance benchmark.
//
// Exercises the exact production path -- parallel parsing, partition
// aggregation, feature build, then full-batch training for N parameter-update
// steps -- over a large minute-level input, and asserts the wall-clock budget.
//
// Run under 4 cores to mirror the budget:  taskset -c 0-3 node src/cli/bench.js
//
// The training step is data-parallel across the same worker pool; its partial
// gradients are identical to the serial path (checked separately in tests).

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLargeMinuteCsv, parallelParseChunks } from "../data/large-input.js";
import { WorkerPool, availableWorkers } from "../core/pool.js";
import { seriesAssemble } from "../core/meter.js";
import { aggregateSeries } from "../core/partition.js";
import { buildFeatureRows, fitScaler, buildMatrix } from "../core/features.js";
import { zeroWeights } from "../core/model.js";
import { shardsFor } from "../core/train.js";
import { NeumaierSum } from "../lib/stats.js";
import { MINUTE_MS } from "../lib/time.js";

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  return process.argv[at + 1];
}

const ROWS = Number(arg("rows", 500_000));
const STEPS = Number(arg("steps", 10));
const LR = Number(arg("lr", 0.05));
const BUDGET_SEC = Number(arg("budget", 9));
const ORIGIN_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "pw-bench-"));
  const path = join(dir, "bench.minute.csv");
  const timings = {};

  let t0 = performance.now();
  await generateLargeMinuteCsv(path, ROWS, { originMs: ORIGIN_MS });
  timings.generateSec = (performance.now() - t0) / 1000;
  const bytes = statSync(path).size;

  const workers = Math.min(4, availableWorkers());
  const pool = await new WorkerPool(workers).start();

  // ---- Parsing ----
  t0 = performance.now();
  const chunks = await parallelParseChunks(path, pool, workers);
  timings.parseSec = (performance.now() - t0) / 1000;

  // ---- Assemble + aggregate to partitions ----
  t0 = performance.now();
  const series = seriesAssemble(chunks, "meter-minute", MINUTE_MS, path);
  const originMs = Math.floor(series.tStart[0] / (5 * MINUTE_MS)) * (5 * MINUTE_MS);
  const { partitions } = aggregateSeries(series, originMs);
  timings.aggregateSec = (performance.now() - t0) / 1000;

  // ---- Features ----
  t0 = performance.now();
  const rows = buildFeatureRows(partitions);
  const scaler = fitScaler(rows);
  const matrix = buildMatrix(rows, scaler);
  timings.featuresSec = (performance.now() - t0) / 1000;

  // ---- Training: STEPS full-batch updates, gradient computed across workers ----
  const shards = shardsFor(matrix, workers);
  const weights = zeroWeights(matrix.dim);
  t0 = performance.now();
  for (let step = 0; step < STEPS; step++) {
    const partials = await Promise.all(
      shards.map((sh) =>
        pool.run("grad", {
          x: matrix.x,
          y: matrix.y,
          n: matrix.n,
          dim: matrix.dim,
          weights,
          rowStart: sh.rowStart,
          rowEnd: sh.rowEnd,
        }),
      ),
    );
    const acc = Array.from({ length: matrix.dim }, () => new NeumaierSum());
    let total = 0;
    for (const { grad, count } of partials) {
      total += count;
      for (let j = 0; j < matrix.dim; j++) acc[j].add(grad[j]);
    }
    const scale = LR / total;
    for (let j = 0; j < matrix.dim; j++) weights[j] -= scale * acc[j].value();
  }
  timings.trainSec = (performance.now() - t0) / 1000;

  const totalSec = timings.parseSec + timings.aggregateSec + timings.featuresSec + timings.trainSec;

  await pool.close();
  rmSync(dir, { recursive: true, force: true });

  const report = {
    input: {
      rows: ROWS,
      bytes,
      megabytes: +(bytes / 1e6).toFixed(2),
      minutes: ROWS,
      partitions: partitions.length,
      featureRows: matrix.n,
      featureDim: matrix.dim,
    },
    workers,
    steps: STEPS,
    budgetSec: BUDGET_SEC,
    timings: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, +v.toFixed(3)])),
    measuredSec: +totalSec.toFixed(3),
    passes: totalSec < BUDGET_SEC,
    weightsFinal: Array.from(weights, (w) => +w.toFixed(6)),
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.passes) {
    console.error(`\nBUDGET FAILED: ${report.measuredSec}s >= ${BUDGET_SEC}s`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
