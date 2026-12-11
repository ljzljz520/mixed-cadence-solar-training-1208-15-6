// Energy allocation kernel: split a roof's canonical energy segments across
// the partners active on each segment, using the integer-bps holdings schedule.
//
// The same kernel runs serially (per-station inference path) and in worker
// shards (mixed-batch path). Shards accumulate per-partner energy in
// Neumaier-compensated sums and the parent merges them the same way, so the
// two paths reproduce each other far below the 0.005 kWh per-household budget.
//
// A "revenue allocation record" is one roof-segment output: roof, interval,
// partner, basis points and the kWh handed over. The benchmark runs 500k of
// these through the sharded kernel.

import { NeumaierSum } from "../lib/stats.js";
import { sliceByHoldings, weightedEnergy, BASIS_TOTAL } from "./holdings.js";
// Allocate one roof. `segments` are canonical non-overlapping energy intervals
// [{roofId, startMs, endMs, energyKwh, source}]; `terms` the holdings schedule.
// Returns flat allocation lines plus per-partner compensated totals. When only
// the totals are needed (the worker hot path), pass { lines: false } to skip
// the per-record object allocations that dominate the 500k benchmark.
export function allocateRoof(roofId, segments, terms, { lines: wantLines = true } = {}) {
  const lines = [];
  const totals = new Map();
  const addTotal = (partnerId, kwh) => {
    let s = totals.get(partnerId);
    if (!s) {
      s = new NeumaierSum();
      totals.set(partnerId, s);
    }
    s.add(kwh);
  };

  for (const seg of segments) {
    const pieces = sliceByHoldings(seg.startMs, seg.endMs, terms);
    for (const piece of pieces) {
      // Energy of the segment that falls inside this constant-share piece.
      const pieceEnergy = seg.energyKwh * ((piece.endMs - piece.startMs) / (seg.endMs - seg.startMs));
      for (const { partnerId, basisPoints } of piece.partners) {
        const kwh = weightedEnergy(pieceEnergy, basisPoints);
        if (wantLines) {
          lines.push({
            roofId,
            partnerId,
            startMs: piece.startMs,
            endMs: piece.endMs,
            basisPoints,
            source: seg.source,
            energyKwh: kwh,
          });
        }
        addTotal(partnerId, kwh);
      }
    }
  }

  const perPartnerKwh = new Map();
  const roofTotal = new NeumaierSum();
  for (const [partnerId, s] of totals) {
    const v = s.value();
    perPartnerKwh.set(partnerId, v);
    roofTotal.add(v);
  }
  return { roofId, lines, perPartnerKwh, totalKwh: roofTotal.value(), basisTotal: BASIS_TOTAL };
}

// Count the allocation lines a shard will produce without storing them. Used
// to pre-size the flat result arrays and to size the benchmark.
export function countShardLines(jobs) {
  let count = 0;
  for (const job of jobs) {
    for (const seg of job.segments) {
      const pieces = sliceByHoldings(seg.startMs, seg.endMs, job.terms);
      for (const piece of pieces) count += piece.partners.length;
    }
  }
  return count;
}

// Shard entry point used both in-process and inside worker threads.
// `jobs` is a contiguous slice of roof jobs [{roofId, segments, terms}].
// Per-partner energy is returned in pre-sized flat arrays to keep the worker
// payload small and avoid per-record boxing on the 500k-record hot path.
export function allocateShard(jobs) {
  const capacity = countShardLines(jobs);
  const roofIds = new Array(capacity);
  const partnerIds = new Array(capacity);
  const energies = new Float64Array(capacity);
  let at = 0;
  let lineCount = 0;
  for (const job of jobs) {
    const { roofId, perPartnerKwh } = allocateRoof(job.roofId, job.segments, job.terms, { lines: false });
    lineCount += countRoofLines(job);
    for (const [partnerId, kwh] of perPartnerKwh) {
      roofIds[at] = roofId;
      partnerIds[at] = partnerId;
      energies[at] = kwh;
      at++;
    }
  }
  return { roofIds, partnerIds, energies, lineCount, capacity: at };
}

function countRoofLines(job) {
  let count = 0;
  for (const seg of job.segments) {
    for (const piece of sliceByHoldings(seg.startMs, seg.endMs, job.terms)) {
      count += piece.partners.length;
    }
  }
  return count;
}

// Merge shard outputs into one Map(roofId -> Map(partnerId -> kwh)) with
// Neumaier compensation at the merge boundary.
export function mergeShards(shardResults) {
  const roofs = new Map();
  let lineCount = 0;
  for (const sh of shardResults) {
    lineCount += sh.lineCount;
    for (let i = 0; i < sh.roofIds.length; i++) {
      const roofId = sh.roofIds[i];
      const partnerId = sh.partnerIds[i];
      let partners = roofs.get(roofId);
      if (!partners) {
        partners = new Map();
        roofs.set(roofId, partners);
      }
      let s = partners.get(partnerId);
      if (!s) {
        s = new NeumaierSum();
        partners.set(partnerId, s);
      }
      s.add(sh.energies[i]);
    }
  }
  const perRoof = new Map();
  for (const [roofId, partners] of roofs) {
    const out = new Map();
    for (const [partnerId, s] of partners) out.set(partnerId, s.value());
    perRoof.set(roofId, out);
  }
  return { perRoof, lineCount };
}
