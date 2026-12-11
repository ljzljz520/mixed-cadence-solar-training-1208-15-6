// Linear energy model in standardized feature space.
//
//   z(x) = sum_j w_j * xhat_j          (xhat = standardized features)
//   energy = yMean + yStd * z
//
// Training is full-batch gradient descent on mean squared error in z-space.
// The centralized reference and the partitioned trainer compute the identical
// gradient; the partitioned path only splits the row set into contiguous shards
// and recombines the partial gradients with Neumaier compensation before the
// same update. Hold-out predictions therefore agree to floating-point noise,
// which is what the < 0.01 kWh acceptance check measures.

import { NeumaierSum } from "../lib/stats.js";

export function zeroWeights(dim) {
  return new Float64Array(dim);
}

// matrix: { x: Float64Array(n*dim), y: Float64Array(n) } with y already centred
// and scaled to z-space, plus n and dim.
export function gradient(matrix, weights) {
  const { x, y, n, dim } = matrix;
  const sums = new Array(dim);
  for (let j = 0; j < dim; j++) sums[j] = new NeumaierSum();
  let pred = 0;
  for (let i = 0; i < n; i++) {
    const base = i * dim;
    pred = 0;
    for (let j = 0; j < dim; j++) pred += weights[j] * x[base + j];
    const err = pred - y[i];
    for (let j = 0; j < dim; j++) sums[j].add(err * x[base + j]);
  }
  const grad = new Float64Array(dim);
  for (let j = 0; j < dim; j++) grad[j] = sums[j].value();
  return grad;
}

// Partial gradient over rows [rowStart,rowEnd).
export function shardGradient(matrix, weights, rowStart, rowEnd) {
  const { x, y, dim } = matrix;
  const sums = new Array(dim);
  for (let j = 0; j < dim; j++) sums[j] = new NeumaierSum();
  let pred = 0;
  for (let i = rowStart; i < rowEnd; i++) {
    const base = i * dim;
    pred = 0;
    for (let j = 0; j < dim; j++) pred += weights[j] * x[base + j];
    const err = pred - y[i];
    for (let j = 0; j < dim; j++) sums[j].add(err * x[base + j]);
  }
  const grad = new Float64Array(dim);
  for (let j = 0; j < dim; j++) grad[j] = sums[j].value();
  return { grad, count: rowEnd - rowStart };
}

function applyStep(weights, grad, lr, n) {
  const scale = lr / n;
  for (let j = 0; j < weights.length; j++) weights[j] -= scale * grad[j];
}

export function centralizedTrain(matrix, steps, lr) {
  const weights = zeroWeights(matrix.dim);
  const loss = [];
  for (let s = 0; s < steps; s++) {
    const g = gradient(matrix, weights);
    applyStep(weights, g, lr, matrix.n);
    loss.push(mseZ(matrix, weights));
  }
  return { weights, loss };
}

// shards: array of {rowStart, rowEnd} covering [0,n).
export function partitionedTrain(matrix, shards, steps, lr) {
  const weights = zeroWeights(matrix.dim);
  const loss = [];
  const dim = matrix.dim;
  for (let s = 0; s < steps; s++) {
    const acc = new Array(dim);
    for (let j = 0; j < dim; j++) acc[j] = new NeumaierSum();
    let total = 0;
    for (const sh of shards) {
      const { grad, count } = shardGradient(matrix, weights, sh.rowStart, sh.rowEnd);
      total += count;
      for (let j = 0; j < dim; j++) acc[j].add(grad[j]);
    }
    const grad = new Float64Array(dim);
    for (let j = 0; j < dim; j++) grad[j] = acc[j].value();
    applyStep(weights, grad, lr, total);
    loss.push(mseZ(matrix, weights));
  }
  return { weights, loss };
}

export function mseZ(matrix, weights) {
  const { x, y, n, dim } = matrix;
  const se = new NeumaierSum();
  for (let i = 0; i < n; i++) {
    const base = i * dim;
    let p = 0;
    for (let j = 0; j < dim; j++) p += weights[j] * x[base + j];
    const e = p - y[i];
    se.add(e * e);
  }
  return n ? se.value() / n : 0;
}

export function predictZ(matrix, weights, rowIndex) {
  const { x, dim } = matrix;
  const base = rowIndex * dim;
  let p = 0;
  for (let j = 0; j < dim; j++) p += weights[j] * x[base + j];
  return p;
}
