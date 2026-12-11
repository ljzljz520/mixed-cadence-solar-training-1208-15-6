// Partner ownership (持份) expressed as integer basis points, 10000 bps = 100%.
// An integer basis keeps "the partners on a roof sum to the whole roof" exact
// for every effective interval, with no floating-point drift when a share is
// transferred mid-period.
//
// A holdings term is [effectiveFromMs, effectiveToMs): half-open in absolute
// time, so a transfer at instant T ends the old term exactly where the new term
// begins and no energy at T is counted twice. Terms are versioned: a later
// import with the same from/to replaces the earlier schedule under a new
// billing version, never mutates an issued statement.

export const BASIS_TOTAL = 10000;

export function validateHoldings(terms, atMs) {
  const active = terms.filter((t) => t.effectiveFromMs <= atMs && atMs < t.effectiveToMs);
  let basis = 0;
  for (const t of active) basis += t.basisPoints;
  if (basis !== BASIS_TOTAL) {
    throw new Error(
      `holdings at ${new Date(atMs).toISOString()} sum to ${basis} bps, expected ${BASIS_TOTAL}`,
    );
  }
  return active;
}

// Terms as imported may share a partner across adjacent intervals. Return the
// active partner -> bps map at an instant.
export function activeHoldingsAt(terms, atMs) {
  const map = new Map();
  for (const t of terms) {
    if (t.effectiveFromMs <= atMs && atMs < t.effectiveToMs) {
      map.set(t.partnerId, (map.get(t.partnerId) ?? 0) + t.basisPoints);
    }
  }
  return map;
}

// Cut an interval [fromMs, toMs) at every holdings boundary inside it,
// producing constant-share pieces. Each piece carries the active schedule so
// the allocator never has to re-scan the full term list.
export function sliceByHoldings(fromMs, toMs, terms) {
  const cuts = new Set([fromMs, toMs]);
  for (const t of terms) {
    if (t.effectiveFromMs > fromMs && t.effectiveFromMs < toMs) cuts.add(t.effectiveFromMs);
    if (t.effectiveToMs > fromMs && t.effectiveToMs < toMs) cuts.add(t.effectiveToMs);
  }
  const boundaries = [...cuts].sort((a, b) => a - b);
  const pieces = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const s = boundaries[i];
    const e = boundaries[i + 1];
    if (e <= s) continue;
    const active = activeHoldingsAt(terms, s);
    if (!active.size) throw new Error(`no active holdings covering ${new Date(s).toISOString()}`);
    let basis = 0;
    for (const b of active.values()) basis += b;
    if (basis !== BASIS_TOTAL) {
      throw new Error(`holdings gap around ${new Date(s).toISOString()}: ${basis} bps`);
    }
    pieces.push({ startMs: s, endMs: e, partners: [...active.entries()].map(([partnerId, basisPoints]) => ({ partnerId, basisPoints })) });
  }
  return pieces;
}

export function weightedEnergy(energyKwh, basisPoints) {
  return (energyKwh * basisPoints) / BASIS_TOTAL;
}

// The bps each partner holds at one instant, as a plain object map.
export function basisAtInstant(terms, atMs) {
  const out = {};
  for (const [partnerId, bps] of activeHoldingsAt(terms, atMs)) out[partnerId] = bps;
  return out;
}
