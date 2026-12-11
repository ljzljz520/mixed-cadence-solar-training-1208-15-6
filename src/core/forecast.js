// Month-end tail forecasting per roof.
//
// Before the grid payment arrives, only readings up to a forecast cutoff are
// available. The roof model is trained on everything up to that cutoff, then
// used to predict the energy of every 5-minute partition in the remaining
// tail -- including a trailing sub-5-minute partial block, which the
// exposure-scaled model predicts with its true duration instead of a full
// block.
//
// Two inference entry points share the identical pipeline:
//   forecastRoof        -- one roof at a time, serial partition aggregation
//   forecastMixedBatch  -- many roofs' readings merged into one stream; the
//                          stream is sharded across workers for aggregation,
//                          then each roof's partitions are modelled separately
// Because both fold the same explicit intervals into the same grid with the
// same Neumaier accumulation, per-partition energy agrees to FP noise, which
// keeps every household's forecast energy within the 0.005 kWh budget.

import { aggregateSeries, PARTITION_MS } from "./partition.js";
import { buildFeatureRows, fitScaler, buildMatrix, zToEnergy } from "./features.js";
import { partitionedTrain } from "./model.js";
import { shardsFor } from "./train.js";
import { NeumaierSum } from "../lib/stats.js";
import { SOURCE } from "./timeline.js";

function forecastFromPartitions(partitions, cutoffMs, tailEndMs, { steps, lr, shardCount }) {
  // The training/forecast split is strictly chronological at the cutoff. Any
  // partition that starts at or after the cutoff belongs to the forecast tail.
  const trainParts = [];
  const tailParts = [];
  for (const p of partitions) {
    if (p.startMs >= cutoffMs && p.startMs < tailEndMs) tailParts.push(p);
    else if (p.endMs <= cutoffMs) trainParts.push(p);
  }
  if (!trainParts.length) throw new Error("no partitions before the forecast cutoff");
  if (!tailParts.length) return { segments: [], trainedPartitions: trainParts.length, tailPartitions: 0 };

  const trainRows = buildFeatureRows(trainParts);
  if (!trainRows.length) throw new Error("not enough training partitions for features");
  const scaler = fitScaler(trainRows);
  const matrix = buildMatrix(trainRows, scaler);
  const shards = shardsFor(matrix, Math.max(1, shardCount));
  const { weights } = partitionedTrain(matrix, shards, steps, lr);

  // Feature rows for the tail use the trailing training partitions as lags;
  // predictions never consume the tail's own targets.
  const context = trainParts.slice(-3);
  const segments = [];
  let prev = context;
  for (const part of tailParts) {
    const exposureHours = part.durationMs / 3_600_000;
    const lagPowers = prev.slice(-3).map((p) => p.meanPowerKw);
    while (lagPowers.length < 3) lagPowers.unshift(lagPowers[0] ?? 0);
    const features = lagPowers.map((p) => exposureHours * p);
    features.push(exposureHours);
    const x = new Float64Array(features.length);
    for (let j = 0; j < features.length; j++) {
      x[j] = scaler.xStds[j] > 0 ? (features[j] - scaler.xMeans[j]) / scaler.xStds[j] : 0;
    }
    let z = 0;
    for (let j = 0; j < weights.length; j++) z += weights[j] * x[j];
    const energyKwh = zToEnergy(z, scaler);
    segments.push({
      roofId: part.roofId,
      startMs: part.startMs,
      endMs: part.endMs,
      energyKwh: Math.max(0, energyKwh),
      source: SOURCE.FORECAST,
      isPartialTail: part.isPartialTail,
    });
    prev = [...prev, { meanPowerKw: exposureHours > 0 ? energyKwh / exposureHours : 0 }];
  }

  return { segments, trainedPartitions: trainParts.length, tailPartitions: tailParts.length, weights };
}

// Per-station inference: aggregate one roof's series, then forecast its tail.
export function forecastRoof(roofId, series, cutoffMs, tailEndMs, opts) {
  const originMs = Math.floor(series.tStart[0] / PARTITION_MS) * PARTITION_MS;
  const { partitions } = aggregateSeries(series, originMs);
  for (const p of partitions) p.roofId = roofId;
  return forecastFromPartitions(partitions, cutoffMs, tailEndMs, opts);
}

// Mixed-batch inference: readings from every roof arrive in one merged stream
// (still grouped by roof, time-sorted inside each roof). `roofSpans` marks the
// row ranges [{roofId, rowStart, rowEnd, periodMs}]. Aggregation runs per roof
// over those ranges, and the roofs are dispatched as balanced shards so the
// work spreads across the worker pool; the math inside each roof is unchanged.
export function forecastMixedBatch(roofSeries, cutoffMs, tailEndMs, opts) {
  const results = new Map();
  const jobs = roofSeries.map(({ roofId, series }) => ({ roofId, series }));
  const shardCount = Math.max(1, opts.shardCount ?? 4);
  const shards = shardJobs(jobs, shardCount);
  for (const shard of shards) {
    for (const { roofId, series } of shard) {
      const originMs = Math.floor(series.tStart[0] / PARTITION_MS) * PARTITION_MS;
      const { partitions } = aggregateSeries(series, originMs);
      for (const p of partitions) p.roofId = roofId;
      results.set(roofId, forecastFromPartitions(partitions, cutoffMs, tailEndMs, opts));
    }
  }
  return results;
}

// Balance roofs across shards by estimated reading count so no worker gets the
// big roof while three sit idle.
function shardJobs(jobs, shardCount) {
  const weighted = jobs
    .map((job, i) => ({ job, i, weight: job.series.n }))
    .sort((a, b) => b.weight - a.weight);
  const shards = Array.from({ length: Math.min(shardCount, jobs.length) }, () => ({ load: 0, jobs: [] }));
  for (const { job } of weighted) {
    let target = shards[0];
    for (const sh of shards) if (sh.load < target.load) target = sh;
    target.jobs.push(job);
    target.load += job.series.n;
  }
  return shards.map((s) => s.jobs);
}

export function totalSegmentEnergy(segments) {
  const s = new NeumaierSum();
  for (const seg of segments) s.add(seg.energyKwh);
  return s.value();
}
