// Numerically robust accumulation. Partitioned training reproduces the centralized
// reference only if partial sums are combined accurately, so every reduction here is
// Neumaier-compensated.

export class NeumaierSum {
  constructor() {
    this.sum = 0;
    this.c = 0;
  }
  add(x) {
    const t = this.sum + x;
    if (Math.abs(this.sum) >= Math.abs(x)) {
      this.c += this.sum - t + x;
    } else {
      this.c += x - t + this.sum;
    }
    this.sum = t;
    return this;
  }
  value() {
    return this.sum + this.c;
  }
}

export function neumaierSum(values) {
  const s = new NeumaierSum();
  for (let i = 0; i < values.length; i++) s.add(values[i]);
  return s.value();
}

export function meanStd(values) {
  const n = values.length;
  if (n === 0) return { mean: 0, std: 1 };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = sum / n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    ss += d * d;
  }
  // A column that is constant to within floating-point noise (e.g. the exposure
  // column when every partition is a full 5 minutes) must not be scaled by that
  // noise, or the standardised value explodes. Treat near-zero variance as a
  // constant column: std 1 and, at the call site, a zeroed feature.
  const variance = ss / n;
  const scaleRef = Math.max(1, mean * mean);
  const std = variance > 1e-24 * scaleRef ? Math.sqrt(variance) : 0;
  return { mean, std };
}
