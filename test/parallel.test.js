import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerPool } from "../src/core/pool.js";
import { generateLargeMinuteCsv, parallelParseChunks } from "../src/data/large-input.js";
import { seriesAssemble } from "../src/core/meter.js";
import { aggregateSeries } from "../src/core/partition.js";
import { buildFeatureRows, fitScaler, buildMatrix } from "../src/core/features.js";
import { zeroWeights, shardGradient, partitionedTrain, centralizedTrain } from "../src/core/model.js";
import { shardsFor } from "../src/core/train.js";
import { MINUTE_MS } from "../src/lib/time.js";

const ROWS = 20_000;

async function smallMatrix(pool, dir) {
  const path = join(dir, "m.csv");
  await generateLargeMinuteCsv(path, ROWS);
  const chunks = await parallelParseChunks(path, pool, 4);
  const series = seriesAssemble(chunks, "meter-minute", MINUTE_MS, path);
  const originMs = Math.floor(series.tStart[0] / (5 * MINUTE_MS)) * (5 * MINUTE_MS);
  const { partitions } = aggregateSeries(series, originMs);
  const rows = buildFeatureRows(partitions);
  const scaler = fitScaler(rows);
  return buildMatrix(rows, scaler);
}

test("worker-parallel gradient equals serial gradient", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-grad-"));
  const pool = await new WorkerPool(4).start();
  try {
    const matrix = await smallMatrix(pool, dir);
    const weights = zeroWeights(matrix.dim);
    for (let j = 0; j < weights.length; j++) weights[j] = 0.1 * (j + 1);

    const serial = new Float64Array(matrix.dim);
    const shards = shardsFor(matrix, 4);
    for (const sh of shards) {
      const { grad } = shardGradient(matrix, weights, sh.rowStart, sh.rowEnd);
      for (let j = 0; j < matrix.dim; j++) serial[j] += grad[j];
    }

    const parallel = await Promise.all(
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
    const summed = new Float64Array(matrix.dim);
    for (const r of parallel) for (let j = 0; j < matrix.dim; j++) summed[j] += r.grad[j];
    for (let j = 0; j < matrix.dim; j++) {
      assert.ok(Math.abs(summed[j] - serial[j]) < 1e-9, `grad[${j}] ${summed[j]} vs ${serial[j]}`);
    }

    // A few full-batch steps must match the centralized trainer exactly.
    const { weights: pw } = partitionedTrain(matrix, shards, 5, 0.05);
    const { weights: cw } = centralizedTrain(matrix, 5, 0.05);
    for (let j = 0; j < matrix.dim; j++) {
      assert.ok(Math.abs(pw[j] - cw[j]) < 1e-12, `weights[${j}] diverged`);
    }
  } finally {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
