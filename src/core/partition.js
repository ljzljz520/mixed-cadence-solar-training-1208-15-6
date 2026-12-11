// Per-5-minute partition aggregation.
//
// Both meter periods fold into one grid of 5-minute partitions. A partition's
// energy is the exact time-weighted integral of every overlapping reading, so a
// 1-minute meter (5 readings) and a 5-minute meter (1 reading) describing the
// same physical load agree to floating-point noise -- no resampling, no
// interpolation.
//
// The final partition may be shorter than 5 minutes when the series ends off the
// grid. It is emitted as its own partition with its true duration and an
// `isPartialTail` flag; it is never merged back into the previous partition.

import { FIVE_MINUTES_MS, HOUR_MS } from "../lib/time.js";
import { NeumaierSum } from "../lib/stats.js";

export const PARTITION_MS = FIVE_MINUTES_MS;

export function aggregateSeries(series, originMs, periodMs = PARTITION_MS) {
  const { tStart, tEnd, p, n } = series;
  const parts = [];
  if (n === 0) return { partitions: parts, originMs, periodMs };

  let cur = null;
  const flush = () => {
    if (!cur) return;
    const energy = cur.energy.value();
    const durationMs = cur.endMs - cur.startMs;
    parts.push({
      seriesLabel: series.label,
      periodMs: series.periodMs,
      index: cur.index,
      startMs: cur.startMs,
      endMs: cur.endMs,
      durationMs,
      durationMin: durationMs / 60_000,
      isPartialTail: durationMs < periodMs,
      energyKwh: energy,
      meanPowerKw: durationMs > 0 ? energy / (durationMs / HOUR_MS) : 0,
      samples: cur.samples,
    });
  };

  for (let i = 0; i < n; i++) {
    const s = tStart[i];
    const e = tEnd[i];
    if (!(e > s) || !Number.isFinite(p[i])) continue;
    const firstBucket = Math.floor(s / periodMs) * periodMs;
    const lastBucket = Math.ceil(e / periodMs) * periodMs;
    for (let b = firstBucket; b < lastBucket; b += periodMs) {
      const os = Math.max(s, b);
      const oe = Math.min(e, b + periodMs);
      if (oe <= os) continue;
      const idx = (b - originMs) / periodMs;
      if (!cur || cur.index !== idx) {
        flush();
        cur = { index: idx, startMs: os, endMs: oe, energy: new NeumaierSum(), samples: [] };
      }
      const energyKwh = (p[i] * (oe - os)) / HOUR_MS;
      cur.energy.add(energyKwh);
      cur.samples.push({
        index: i,
        startMs: s,
        endMs: e,
        overlapStartMs: os,
        overlapEndMs: oe,
        powerKw: p[i],
        energyKwh,
      });
      // Grow the observed span to the union of the partition's readings.
      if (os < cur.startMs) cur.startMs = os;
      if (oe > cur.endMs) cur.endMs = oe;
    }
  }
  flush();
  return { partitions: parts, originMs, periodMs };
}

export function partitionRange(partitions) {
  if (partitions.length === 0) return null;
  return {
    startMs: partitions[0].startMs,
    endMs: partitions[partitions.length - 1].endMs,
    count: partitions.length,
  };
}
