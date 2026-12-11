// Feature construction over partitions.
//
// The predicted quantity is a partition's *energy* (kWh). The model is linear in
// the parameters once features are exposure-scaled:
//
//   energy_i = exposureHours_i * ( b0 + sum_{k=1..LAG} b_k * meanPower_{i-k} )
//
// so a short tail partition (exposureHours < 5/60) is modelled with its true
// exposure instead of being treated as a full 5-minute block.
//
// Features for partition i use partitions i-1..i-LAG only; the forecast never
// sees its own target.

import { HOUR_MS } from "../lib/time.js";
import { meanStd } from "../lib/stats.js";

export const FEATURE_LAG = 3;

export function buildFeatureRows(partitions) {
  const rows = new Array(partitions.length).fill(null);
  for (let i = FEATURE_LAG; i < partitions.length; i++) {
    const part = partitions[i];
    const exposureHours = part.durationMs / HOUR_MS;
    const prevPower = [];
    for (let k = 1; k <= FEATURE_LAG; k++) prevPower.push(partitions[i - k].meanPowerKw);
    const features = prevPower.map((p) => exposureHours * p);
    features.push(exposureHours); // intercept, scaled by exposure
    rows[i] = {
      partitionIndex: i,
      startMs: part.startMs,
      endMs: part.endMs,
      durationMs: part.durationMs,
      durationMin: part.durationMin,
      isPartialTail: part.isPartialTail,
      exposureHours,
      prevPowerKw: prevPower,
      features,
      targetEnergyKwh: part.energyKwh,
      usedPartitionIndices: [i - 3, i - 2, i - 1],
    };
  }
  return rows.filter(Boolean);
}

export function fitScaler(rows) {
  const dim = rows[0].features.length;
  const xMeans = new Float64Array(dim);
  const xStds = new Float64Array(dim);
  for (let j = 0; j < dim; j++) {
    const col = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) col[i] = rows[i].features[j];
    const { mean, std } = meanStd(col);
    xMeans[j] = mean;
    xStds[j] = std;
  }
  const targets = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) targets[i] = rows[i].targetEnergyKwh;
  const { mean: yMean, std: yStd } = meanStd(targets);
  return { xMeans, xStds, yMean, yStd, dim };
}

// Standardise x and target into z-space; returns the flat matrix used by both
// trainers plus the per-row metadata needed for traceability. A constant feature
// column (std 0) standardises to 0, contributing nothing.
export function buildMatrix(rows, scaler) {
  const n = rows.length;
  const dim = scaler.dim;
  const x = new Float64Array(n * dim);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = rows[i].features;
    const base = i * dim;
    for (let j = 0; j < dim; j++) {
      x[base + j] = scaler.xStds[j] > 0 ? (f[j] - scaler.xMeans[j]) / scaler.xStds[j] : 0;
    }
    y[i] = scaler.yStd > 0 ? (rows[i].targetEnergyKwh - scaler.yMean) / scaler.yStd : 0;
  }
  return { x, y, n, dim, rows };
}

export function standardizeFeature(value, scaler, j) {
  return scaler.xStds[j] > 0 ? (value - scaler.xMeans[j]) / scaler.xStds[j] : 0;
}

// Convert a z-space prediction back to kWh.
export function zToEnergy(z, scaler) {
  return scaler.yStd > 0 ? scaler.yMean + scaler.yStd * z : scaler.yMean;
}
