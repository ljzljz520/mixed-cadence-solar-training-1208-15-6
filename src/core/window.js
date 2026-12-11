// Partitioned power training window.
//
// A window aligns a 1-minute meter and a 5-minute meter for the same roof onto
// one 5-minute partition grid, builds per-partition energy features, and splits
// the partitions into a training segment and a hold-out segment by time
// (never by random shuffle -- the last `holdoutCount` partitions are held out).
//
// Every produced row carries the raw samples that fed its features, so any
// prediction can be walked back to the exact real-world time span it covers.

import { aggregateSeries, PARTITION_MS } from "./partition.js";
import { buildFeatureRows, fitScaler, buildMatrix } from "./features.js";

export function chooseOrigin(minuteSeries, fiveSeries) {
  const firstStart = Math.min(minuteSeries.tStart[0], fiveSeries.tStart[0]);
  return Math.floor(firstStart / PARTITION_MS) * PARTITION_MS;
}

export function buildWindow({
  minuteSeries,
  fiveSeries,
  holdoutCount = 12,
  anchorSeries = minuteSeries,
}) {
  const originMs = chooseOrigin(minuteSeries, fiveSeries);

  const minutePartitions = aggregateSeries(minuteSeries, originMs);
  const fivePartitions = aggregateSeries(fiveSeries, originMs);

  // Align the two series on partition index. Partitions present in one but not
  // the other (e.g. a series that starts/stops early) are reported, not silently
  // dropped from the audit trail.
  const fiveByIndex = new Map(fivePartitions.partitions.map((p) => [p.index, p]));
  const alignment = [];
  for (const mp of minutePartitions.partitions) {
    const fp = fiveByIndex.get(mp.index) ?? null;
    if (fp) fiveByIndex.delete(mp.index);
    alignment.push({ index: mp.index, minute: mp, five: fp });
  }
  const minuteOnly = fiveByIndex.size;

  // Build the canonical partition list from the anchor series, then attach the
  // aligned counterpart for traceability.
  const anchorPartitions = anchorSeries === fiveSeries ? fivePartitions.partitions : minutePartitions.partitions;
  const counterpartByIndex = new Map(
    (anchorSeries === fiveSeries ? minutePartitions.partitions : fivePartitions.partitions).map((p) => [
      p.index,
      p,
    ]),
  );
  for (const part of anchorPartitions) {
    part.aligned = counterpartByIndex.get(part.index) ?? null;
  }

  const rows = buildFeatureRows(anchorPartitions);
  const nRows = rows.length;
  if (nRows === 0) throw new Error("not enough partitions to build a window");

  const holdoutCountClamped = Math.min(Math.max(1, holdoutCount), Math.max(1, nRows - 1));
  const splitRow = nRows - holdoutCountClamped;

  const trainRows = rows.slice(0, splitRow);
  const holdoutRows = rows.slice(splitRow);

  const scaler = fitScaler(trainRows);
  const trainMatrix = buildMatrix(trainRows, scaler);
  const holdoutMatrix = buildMatrix(holdoutRows, scaler);

  return {
    originMs,
    periodMs: PARTITION_MS,
    anchorSeriesLabel: anchorSeries.label,
    minutePartitions,
    fivePartitions,
    alignment,
    minuteOnlyPartitions: minuteOnly,
    partitions: anchorPartitions,
    rows,
    splitRow,
    holdoutCount: holdoutCountClamped,
    trainRows,
    holdoutRows,
    scaler,
    trainMatrix,
    holdoutMatrix,
  };
}

export function windowSummary(win) {
  const parts = win.partitions;
  const last = parts[parts.length - 1];
  return {
    originUtc: new Date(win.originMs).toISOString(),
    periodMinutes: win.periodMs / 60_000,
    partitionCount: parts.length,
    trainRowCount: win.trainRows.length,
    holdoutRowCount: win.holdoutRows.length,
    firstPartitionStartUtc: new Date(parts[0].startMs).toISOString(),
    lastPartitionEndUtc: new Date(last.endMs).toISOString(),
    lastPartitionPartial: last.isPartialTail,
    lastPartitionDurationMin: last.durationMin,
    minutePartitionCount: win.minutePartitions.partitions.length,
    fivePartitionCount: win.fivePartitions.partitions.length,
    unalignedMinutePartitions: win.minuteOnlyPartitions,
  };
}

// Exact-time coverage of a partition, in absolute ms, plus its raw samples from
// both meters (for the audit trail).
export function partitionCoverage(part) {
  const minuteSamples = part.samples.map((s) => ({
    meter: part.seriesLabel,
    index: s.index,
    startUtc: new Date(s.startMs).toISOString(),
    endUtc: new Date(s.endMs).toISOString(),
    overlapStartUtc: new Date(s.overlapStartMs).toISOString(),
    overlapEndUtc: new Date(s.overlapEndMs).toISOString(),
    durationSec: (s.overlapEndMs - s.overlapStartMs) / 1000,
    powerKw: s.powerKw,
    energyKwh: s.energyKwh,
  }));
  const counterpart = part.aligned
    ? part.aligned.samples.map((s) => ({
        meter: part.aligned.seriesLabel,
        index: s.index,
        startUtc: new Date(s.startMs).toISOString(),
        endUtc: new Date(s.endMs).toISOString(),
        overlapStartUtc: new Date(s.overlapStartMs).toISOString(),
        overlapEndUtc: new Date(s.overlapEndMs).toISOString(),
        durationSec: (s.overlapEndMs - s.overlapStartMs) / 1000,
        powerKw: s.powerKw,
        energyKwh: s.energyKwh,
      }))
    : [];
  return {
    partitionIndex: part.index,
    startUtc: new Date(part.startMs).toISOString(),
    endUtc: new Date(part.endMs).toISOString(),
    durationSec: part.durationMs / 1000,
    durationMin: part.durationMin,
    isPartialTail: part.isPartialTail,
    energyKwh: part.energyKwh,
    meanPowerKw: part.meanPowerKw,
    anchorMeter: part.seriesLabel,
    anchorSamples: minuteSamples,
    counterpartMeter: part.aligned?.seriesLabel ?? null,
    counterpartEnergyKwh: part.aligned?.energyKwh ?? null,
    counterpartSamples: counterpart,
  };
}
