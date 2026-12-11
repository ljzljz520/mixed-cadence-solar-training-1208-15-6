// Assemble the full build artifact consumed by the web UI: window summary,
// alignment audit, per-partition coverage, hold-out prediction traces, and the
// acceptance comparison against the centralized reference.

import { readFileSync } from "node:fs";
import { loadMeterCsv } from "./meter.js";
import { buildWindow, windowSummary } from "./window.js";
import {
  trainWindow,
  centralizedReference,
  buildPredictionTraces,
  DEFAULT_STEPS,
  DEFAULT_LR,
} from "./train.js";
import { toIso, formatOffset, offsetLabel } from "../lib/time.js";
import { NeumaierSum } from "../lib/stats.js";

function sum(values) {
  const s = new NeumaierSum();
  for (const v of values) s.add(v);
  return s.value();
}

export async function buildArtifact({ dataDir, meta, holdoutCount = 12, steps = DEFAULT_STEPS, lr = DEFAULT_LR }) {
  const minutePath = `${dataDir}/${meta.files.minute}`;
  const fivePath = `${dataDir}/${meta.files.fiveMinute}`;

  const minuteSeries = await loadMeterCsv(minutePath, { label: "meter-minute", periodMs: 60_000 });
  const fiveSeries = await loadMeterCsv(fivePath, { label: "meter-five-minute", periodMs: 300_000 });

  const win = buildWindow({ minuteSeries, fiveSeries, holdoutCount, anchorSeries: minuteSeries });
  const { weights, loss } = trainWindow(win, { steps, lr });
  const reference = centralizedReference(win, { steps, lr });
  const traces = buildPredictionTraces(win, weights);

  const partitionedHoldoutEnergy = sum(traces.map((t) => t.predictedEnergyKwh));
  const centralizedHoldoutEnergy = reference.holdoutPredictedEnergyKwh;
  const actualHoldoutEnergy = sum(win.holdoutRows.map((r) => r.targetEnergyKwh));
  const energyDeviation = Math.abs(partitionedHoldoutEnergy - centralizedHoldoutEnergy);

  // Per-partition alignment audit: minute vs five-minute energy on the same grid.
  const alignmentRows = win.alignment.map(({ index, minute, five }) => {
    const diff = five ? minute.energyKwh - five.energyKwh : null;
    return {
      index,
      startUtc: toIso(minute.startMs),
      endUtc: toIso(minute.endMs),
      durationMin: minute.durationMin,
      isPartialTail: minute.isPartialTail,
      minuteEnergyKwh: minute.energyKwh,
      fiveEnergyKwh: five ? five.energyKwh : null,
      fiveSampleCount: five ? five.samples.length : 0,
      energyDiffKwh: diff,
    };
  });
  const maxAlignDiff = Math.max(
    0,
    ...alignmentRows.filter((r) => r.energyDiffKwh !== null).map((r) => Math.abs(r.energyDiffKwh)),
  );

  // Tail partitions presented separately, never folded into the prior partition.
  const tailPartitions = win.partitions.filter((p) => p.isPartialTail).map((p) => ({
    index: p.index,
    startUtc: toIso(p.startMs),
    endUtc: toIso(p.endMs),
    durationMin: p.durationMin,
    energyKwh: p.energyKwh,
    meanPowerKw: p.meanPowerKw,
    reason: "series ends off the 5-minute grid; kept as its own partition",
  }));

  // One compact row per partition for the timeline.
  const partitionList = win.partitions.map((p, i) => {
    const row = win.rows.find((r) => r.partitionIndex === i) ?? null;
    return {
      partitionIndex: i,
      startUtc: toIso(p.startMs),
      endUtc: toIso(p.endMs),
      durationMin: p.durationMin,
      isPartialTail: p.isPartialTail,
      energyKwh: p.energyKwh,
      meanPowerKw: p.meanPowerKw,
      split: i >= win.splitRow ? "holdout" : "train",
      hasForecast: Boolean(row),
    };
  });

  const predictions = traces.map((t) => ({
    partitionIndex: t.partitionIndex,
    startUtc: t.coverage.startUtc,
    endUtc: t.coverage.endUtc,
    durationMin: t.coverage.durationMin,
    isPartialTail: t.coverage.isPartialTail,
    predictedEnergyKwh: t.predictedEnergyKwh,
    actualEnergyKwh: t.actualEnergyKwh,
    residualKwh: t.residualKwh,
    usedPartitionIndices: t.usedPartitionIndices,
    usedPartitions: t.usedPartitions,
    features: t.features,
    contributions: t.contributions,
    coverage: t.coverage,
  }));

  const divergence = {
    weightsMaxAbsDiff: Math.max(...weights.map((w, j) => Math.abs(w - reference.weights[j]))),
  };

  return {
    generatedAtUtc: new Date().toISOString(),
    roofId: meta.roofId,
    displayOffsetMinutes: meta.displayOffsetMinutes,
    displayOffsetLabel: offsetLabel(meta.displayOffsetMinutes),
    displayOriginLabel: formatOffset(win.originMs, meta.displayOffsetMinutes),
    window: windowSummary(win),
    model: {
      kind: "exposure-scaled linear energy model, full-batch gradient descent",
      featureLag: 3,
      steps,
      learningRate: lr,
      weightsStd: Array.from(weights),
      scaler: {
        xMeans: Array.from(win.scaler.xMeans),
        xStds: Array.from(win.scaler.xStds),
        yMean: win.scaler.yMean,
        yStd: win.scaler.yStd,
      },
      finalTrainingLossZ: loss.length ? loss[loss.length - 1] : null,
    },
    alignment: {
      maxAbsEnergyDiffKwh: maxAlignDiff,
      rows: alignmentRows,
    },
    partitions: partitionList,
    tailPartitions,
    predictions,
    holdoutEvaluation: {
      holdoutPartitionCount: win.holdoutRows.length,
      partitionedPredictedEnergyKwh: partitionedHoldoutEnergy,
      centralizedReferenceEnergyKwh: centralizedHoldoutEnergy,
      actualEnergyKwh: actualHoldoutEnergy,
      energyDeviationKwh: energyDeviation,
      toleranceKwh: 0.01,
      passes: energyDeviation < 0.01,
      weightsMaxAbsDiff: divergence.weightsMaxAbsDiff,
    },
  };
}

export function loadMeta(dataDir) {
  return JSON.parse(readFileSync(`${dataDir}/roof-01.meta.json`, "utf8"));
}
