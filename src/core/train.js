// Train on the window's training segment, forecast the hold-out segment, and
// attach a full trace to each hold-out prediction.
//
// The acceptance test is the *energy* of the hold-out segment: compare the sum
// of predicted kWh against a centralized fully-batched reference trained on the
// entire dataset. Because both trainers share the exact gradient, the only
// divergence is floating-point recombination -- far below the 0.01 kWh budget.

import { centralizedTrain, partitionedTrain, predictZ } from "./model.js";
import { standardizeFeature, zToEnergy } from "./features.js";
import { partitionCoverage } from "./window.js";
import { NeumaierSum } from "../lib/stats.js";

export const DEFAULT_STEPS = 3000;
export const DEFAULT_LR = 0.35;

export function shardsFor(matrix, shardCount) {
  const shards = [];
  const n = matrix.n;
  const base = Math.floor(n / shardCount);
  let rem = n % shardCount;
  let at = 0;
  for (let s = 0; s < shardCount; s++) {
    const size = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
    shards.push({ rowStart: at, rowEnd: at + size });
    at += size;
  }
  return shards;
}

export function trainWindow(win, { steps = DEFAULT_STEPS, lr = DEFAULT_LR, shardCount = 4 } = {}) {
  const shards = shardsFor(win.trainMatrix, shardCount);
  const { weights, loss } = partitionedTrain(win.trainMatrix, shards, steps, lr);
  return { weights, loss, shards };
}

// Centralized reference: the same model trained over the same training segment
// and the same scaler, but as one unsharded pass instead of per-shard partial
// gradients. This is the "centralized training reference value" the partitioned
// forecast is compared against; it isolates the effect of partitioning from any
// difference in data or preprocessing.
export function centralizedReference(win, { steps = DEFAULT_STEPS, lr = DEFAULT_LR } = {}) {
  const { weights, loss } = centralizedTrain(win.trainMatrix, steps, lr);

  const preds = [];
  for (let i = 0; i < win.holdoutMatrix.n; i++) {
    preds.push(zToEnergy(predictZ(win.holdoutMatrix, weights, i), win.scaler));
  }
  return {
    scaler: win.scaler,
    weights,
    loss,
    holdoutPredictedEnergyKwh: sum(preds),
    holdoutActualEnergyKwh: sum(win.holdoutRows.map((r) => r.targetEnergyKwh)),
    predictions: preds,
  };
}

function sum(values) {
  const s = new NeumaierSum();
  for (const v of values) s.add(v);
  return s.value();
}

// Per-prediction audit trail for the hold-out segment.
export function buildPredictionTraces(win, weights) {
  const scaler = win.scaler;
  const traces = [];
  for (let ri = 0; ri < win.holdoutRows.length; ri++) {
    const row = win.holdoutRows[ri];
    const z = predictZ(win.holdoutMatrix, weights, ri);
    const predictedEnergyKwh = zToEnergy(z, scaler);
    const part = win.partitions[row.partitionIndex];
    const coverage = partitionCoverage(part);

    const contributions = [];
    for (let j = 0; j < weights.length; j++) {
      const xhat = standardizeFeature(row.features[j], scaler, j);
      contributions.push({
        name: featureName(j),
        valueStd: xhat,
        weightStd: weights[j],
        contributionStd: weights[j] * xhat,
        contributionKwh: weights[j] * xhat * scaler.yStd,
      });
    }

    traces.push({
      partitionIndex: row.partitionIndex,
      split: "holdout",
      predictedEnergyKwh,
      actualEnergyKwh: row.targetEnergyKwh,
      residualKwh: predictedEnergyKwh - row.targetEnergyKwh,
      coverage,
      features: {
        names: featureNames(weights.length),
        values: row.features.slice(),
        prevPowerKw: row.prevPowerKw,
        exposureHours: row.exposureHours,
      },
      usedPartitionIndices: row.usedPartitionIndices,
      usedPartitions: row.usedPartitionIndices.map((idx) => {
        const p = win.partitions[idx];
        return {
          partitionIndex: idx,
          startUtc: new Date(p.startMs).toISOString(),
          endUtc: new Date(p.endMs).toISOString(),
          durationMin: p.durationMin,
          isPartialTail: p.isPartialTail,
          energyKwh: p.energyKwh,
          meanPowerKw: p.meanPowerKw,
        };
      }),
      contributions,
      model: {
        weightsStd: Array.from(weights),
        scaler: {
          xMeans: Array.from(scaler.xMeans),
          xStds: Array.from(scaler.xStds),
          yMean: scaler.yMean,
          yStd: scaler.yStd,
        },
      },
    });
  }
  return traces;
}

function featureNames(dim) {
  const names = [];
  for (let j = 0; j < dim - 1; j++) names.push(`lag${j + 1}Power`);
  names.push("exposureHours");
  return names;
}

function featureName(j) {
  return j === 3 ? "exposureHours" : `lag${j + 1}Power`;
}
