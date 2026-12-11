// Canonical energy timeline for one roof and one billing version.
//
// Incoming meter / clearing records are explicit time intervals carrying an
// energy (kWh), mirroring the meter convention in src/core/meter.js. Four
// sources may show up at a rerun:
//
//   observed          -- a meter reading that was present when billing ran
//   correction        -- a true corrected reading for an earlier interval; it
//                        supersedes the observed record it targets, by id or by
//                        exact interval match
//   virtual-resample  -- a late resampling of readings already covered at another
//                        granularity. It never adds energy: any interval already
//                        covered by a non-virtual canonical record is dropped.
//   forecast          -- model output for the not-yet-metered month-end tail
//
// The build keeps only the records that should actually count, tagged with why.
// Estimation relies on timestamps and *effective coverage*, so overlapping
// rounded blocks can never be counted twice. Two non-virtual canonical records
// that genuinely overlap (not an exact replacement) are rejected rather than
// silently double-paid.

export const SOURCE = Object.freeze({
  OBSERVED: "observed",
  CORRECTION: "correction",
  VIRTUAL_RESAMPLE: "virtual-resample",
  FORECAST: "forecast",
});

function keyOf(r) {
  return `${r.startMs}|${r.endMs}`;
}

// Coverage fraction of [aStart,aEnd) inside [bStart,bEnd).
function overlapFraction(aStart, aEnd, bStart, bEnd) {
  const s = Math.max(aStart, bStart);
  const e = Math.min(aEnd, bEnd);
  const span = e - s;
  return span <= 0 ? 0 : span / (aEnd - aStart);
}

export function canonicalizeTimeline(records) {
  const ordered = [...records].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const canonical = [];
  const dropped = [];

  // Apply corrections first: an exact id or exact-interval match removes the
  // prior non-correction record, then the correction takes its place.
  const byId = new Map();
  for (const r of ordered) if (r.recordId) byId.set(r.recordId, r);

  const supersededIds = new Set();
  const supersededIntervals = new Set();
  for (const r of ordered) {
    if (r.source !== SOURCE.CORRECTION) continue;
    if (r.supersedesRecordId) supersededIds.add(r.supersedesRecordId);
    if (r.supersedesInterval) supersededIntervals.add(keyOf(r.supersedesInterval));
  }

  const kept = [];
  for (const r of ordered) {
    if (supersededIds.has(r.recordId)) {
      dropped.push({ recordId: r.recordId, reason: "superseded-by-correction-id" });
      continue;
    }
    if (supersededIntervals.has(keyOf(r)) && r.source !== SOURCE.CORRECTION) {
      dropped.push({ recordId: r.recordId ?? null, reason: "superseded-by-correction-interval" });
      continue;
    }
    kept.push(r);
  }

  for (const r of kept) {
    if (!(r.endMs > r.startMs)) throw new Error(`record ${r.recordId ?? keyOf(r)} has non-positive interval`);
    if (!(r.energyKwh >= 0) || !Number.isFinite(r.energyKwh)) {
      throw new Error(`record ${r.recordId ?? keyOf(r)} has invalid energy`);
    }

    // Virtual resampling: the record counts only if its whole interval is
    // absent from the real (non-virtual) canonical records. If it is covered at
    // all, the coarser reading adds nothing -- the exact portion does not
    // matter because timestamps and effective coverage drive estimation.
    if (r.source === SOURCE.VIRTUAL_RESAMPLE) {
      let covered = 0;
      for (const c of canonical) {
        if (c.source === SOURCE.VIRTUAL_RESAMPLE) continue;
        covered += overlapFraction(r.startMs, r.endMs, c.startMs, c.endMs);
      }
      if (covered > 1e-9) {
        dropped.push({
          recordId: r.recordId ?? null,
          reason: "virtual-resample-covered-by-observed",
          coveredFraction: Math.min(1, covered),
        });
        continue;
      }
    }

    // Guard against genuine double counting among records that both carry
    // real energy. Exact-interval replacement already happened above.
    for (const c of canonical) {
      if (c.source === SOURCE.VIRTUAL_RESAMPLE || r.source === SOURCE.VIRTUAL_RESAMPLE) continue;
      const os = Math.max(r.startMs, c.startMs);
      const oe = Math.min(r.endMs, c.endMs);
      if (oe > os) {
        throw new Error(
          `overlapping real-energy records: ${r.recordId ?? keyOf(r)} vs ${c.recordId ?? keyOf(c)} ` +
            `on [${new Date(os).toISOString()}, ${new Date(oe).toISOString()})`,
        );
      }
    }
    canonical.push(r);
  }

  canonical.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { canonical, dropped };
}

// Effective coverage summary of a canonical timeline over [fromMs, toMs):
// total energy plus the fraction of the requested span actually covered. The
// coverage fraction is what a reviewer uses to judge whether an estimate rests
// on complete readings or a gap.
export function effectiveCoverage(fromMs, toMs, canonical) {
  const spanMs = toMs - fromMs;
  if (!(spanMs > 0)) throw new Error("coverage window must be positive");
  let coveredMs = 0;
  let energy = 0;
  const bySource = new Map();
  for (const r of canonical) {
    const os = Math.max(r.startMs, fromMs);
    const oe = Math.min(r.endMs, toMs);
    if (oe <= os) continue;
    const partMs = oe - os;
    coveredMs += partMs;
    const partEnergy = r.energyKwh * (partMs / (r.endMs - r.startMs));
    energy += partEnergy;
    bySource.set(r.source, (bySource.get(r.source) ?? 0) + partEnergy);
  }
  return {
    startMs: fromMs,
    endMs: toMs,
    energyKwh: energy,
    coveredFraction: Math.min(1, coveredMs / spanMs),
    energyBySource: Object.fromEntries(bySource),
  };
}
