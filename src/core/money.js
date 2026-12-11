// Money is integer cents (分). Energy and rates are floats, but every signable
// amount crosses into integer cents through one rounding rule, so the two
// inference paths and the two settlement stages can be compared to the cent and
// totals can be made exact rather than "close".

export function roundHalfUpCents(yuan) {
  // Amounts in this domain are non-negative; keep an explicit sign path so a
  // difference (which may be negative) rounds symmetrically.
  return yuan >= 0 ? Math.floor(yuan * 100 + 0.5) : -Math.floor(-yuan * 100 + 0.5);
}

export function centsToYuan(cents) {
  return cents / 100;
}

// Energy money before the cent boundary, kept as a float for audit/display.
export function energyToYuan(energyKwh, yuanPerKwh) {
  return energyKwh * yuanPerKwh;
}

// Largest-remainder allocation of an integer-cent total across non-negative
// weights. Every cent is assigned exactly once: floors first, then the leftover
// cents go to the largest fractional remainders. The result always sums to
// totalCents exactly, which is what makes the 120 household accounts reconcile
// to the grid payment to the cent.
export function largestRemainderCents(totalCents, weights) {
  const n = weights.length;
  if (n === 0) return [];
  let weightSum = 0;
  for (let i = 0; i < n; i++) {
    if (!(weights[i] >= 0)) throw new Error(`allocation weight[${i}] must be non-negative`);
    weightSum += weights[i];
  }
  if (!(weightSum > 0)) throw new Error("allocation weights sum to zero");
  if (!Number.isInteger(totalCents)) throw new Error("totalCents must be integer cents");

  const floors = new Int32Array(n);
  const fractions = new Float64Array(n);
  let assigned = 0;
  for (let i = 0; i < n; i++) {
    const exact = (totalCents * weights[i]) / weightSum;
    floors[i] = Math.floor(exact);
    fractions[i] = exact - floors[i];
    assigned += floors[i];
  }
  let leftover = totalCents - assigned;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const d = fractions[b] - fractions[a];
    return d !== 0 ? d : a - b; // deterministic tie-break: lowest index first
  });
  for (let k = 0; k < leftover; k++) floors[order[k]]++;

  const out = Array.from(floors);
  let check = 0;
  for (const c of out) check += c;
  if (check !== totalCents) throw new Error(`largest-remainder mismatch: ${check} != ${totalCents}`);
  return out;
}
