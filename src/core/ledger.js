// Grid hourly ledger (电网逐时底簿): the authoritative hour-bucketed readings
// the grid operator pays against. Every energy segment, meter reading or
// forecast, folds into hourly buckets by exact time overlap, so a ledger
// bucket can be compared against the meter timeline before and after a rerun.
//
// At finalization the ledger also carries the actual remittance per roof in
// integer cents. The sum of the 120 household final receipts must equal that
// remittance exactly; the largest-remainder split in statement.js is what
// guarantees it.

import { HOUR_MS } from "../lib/time.js";
import { NeumaierSum } from "../lib/stats.js";

export function hourBucketStart(ms) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

// Fold explicit energy intervals into hourly buckets. A segment crossing an
// hour boundary contributes energy proportional to the overlap, so rounded
// 5-minute blocks never double-count at a bucket edge.
export function foldIntoHourly(segments) {
  const buckets = new Map();
  for (const seg of segments) {
    let bStart = hourBucketStart(seg.startMs);
    const lastStart = hourBucketStart(seg.endMs - 1);
    while (bStart <= lastStart) {
      const bEnd = bStart + HOUR_MS;
      const os = Math.max(seg.startMs, bStart);
      const oe = Math.min(seg.endMs, bEnd);
      if (oe > os) {
        const kwh = seg.energyKwh * ((oe - os) / (seg.endMs - seg.startMs));
        let b = buckets.get(bStart);
        if (!b) {
          b = { startMs: bStart, endMs: bEnd, energyKwh: 0, sources: new Set() };
          buckets.set(bStart, b);
        }
        b.energyKwh += kwh;
        b.sources.add(seg.source);
      }
      bStart += HOUR_MS;
    }
  }
  return [...buckets.values()]
    .sort((a, b) => a.startMs - b.startMs)
    .map((b) => ({ startMs: b.startMs, endMs: b.endMs, energyKwh: b.energyKwh, sources: [...b.sources] }));
}

// Compare two hourly folds bucket-by-bucket. Used to prove a rerun before
// issuance and a rerun after issuance reconcile against the same grid ledger.
export function diffHourly(reference, candidate) {
  const ref = new Map(reference.map((b) => [b.startMs, b]));
  const cand = new Map(candidate.map((b) => [b.startMs, b]));
  const rows = [];
  let maxAbsDiff = 0;
  for (const start of [...ref.keys(), ...cand.keys()].sort((a, b) => a - b)) {
    const a = ref.get(start)?.energyKwh ?? 0;
    const b = cand.get(start)?.energyKwh ?? 0;
    const diff = b - a;
    if (Math.abs(diff) > maxAbsDiff) maxAbsDiff = Math.abs(diff);
    rows.push({ startMs: start, referenceKwh: a, candidateKwh: b, diffKwh: diff });
  }
  return { rows, maxAbsDiffKwh: maxAbsDiff };
}

// Roof-level payment book embedded in the grid ledger.
export function validateRemittance(ledger) {
  const s = new NeumaierSum();
  const perRoof = new Map();
  for (const row of ledger.roofPayments ?? []) {
    if (!Number.isInteger(row.paymentCents) || row.paymentCents < 0) {
      throw new Error(`ledger payment for ${row.roofId} must be non-negative integer cents`);
    }
    s.add(row.paymentCents);
    perRoof.set(row.roofId, row.paymentCents);
  }
  return { perRoof, totalCents: s.value() };
}
