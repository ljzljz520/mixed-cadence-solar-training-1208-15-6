// Settlement orchestration over a mixed-sampling fleet.
//
// runProvisional() takes the meter readings available before the grid payment,
// forecasts each roof's month-end tail, canonicalizes observed + forecast
// segments (with any late correction / virtual-resample records applied),
// allocates energy to partners by their holdings effective dates, and prices
// provisional statement lines.
//
// Two inference paths are offered over the identical input:
//   per-station  -- one roof at a time through forecastRoof()
//   mixed-batch  -- all roofs merged and shard-balanced through
//                   forecastMixedBatch()
// Both return per-partner kWh that must agree within 0.005 kWh, and after the
// shared cent rounding their signable amounts match to the cent.
//
// runFinal() replaces forecast energy with actual meter energy, reconciles
// against the grid hourly ledger, and splits the actual remittance so the
// household receipts equal the grid total exactly.

import { makeSeries } from "./meter.js";
import { canonicalizeTimeline, effectiveCoverage, SOURCE } from "./timeline.js";
import { forecastRoof, forecastMixedBatch, totalSegmentEnergy } from "./forecast.js";
import { allocateRoof, allocateShard, mergeShards } from "./allocate.js";
import { buildProvisionalLines, buildFinalLines, reconcileTotals } from "./statement.js";
import { foldIntoHourly, diffHourly, validateRemittance } from "./ledger.js";
import { MINUTE_MS } from "../lib/time.js";

function toSeries(roofId, readings, label) {
  const rows = [...readings].sort((a, b) => a.startMs - b.startMs);
  const periodMs = rows.length ? rows[0].endMs - rows[0].startMs : MINUTE_MS;
  return makeSeries(
    `${roofId}:${label}`,
    periodMs,
    Float64Array.from(rows.map((r) => r.startMs)),
    Float64Array.from(rows.map((r) => r.endMs)),
    Float64Array.from(rows.map((r) => r.powerKw)),
  );
}

// Power readings -> explicit energy records, preserving each meter's source
// tag so coarser resamplings can be de-duplicated during canonicalization.
function readingsToSegments(roofId, readings) {
  return readings.map((r) => ({
    roofId,
    recordId: r.recordId,
    startMs: r.startMs,
    endMs: r.endMs,
    energyKwh: (r.powerKw * (r.endMs - r.startMs)) / 3_600_000,
    source: r.source ?? SOURCE.OBSERVED,
  }));
}

// Build the canonical timeline for one roof at one billing version. The
// forecast tail covers [cutoffMs, tailEndMs); observed readings cover the rest.
// Late clearing (corrections / virtual resamples) is only attached on a rerun,
// never on the first provisional build, mirroring when it physically arrives.
function buildRoofTimeline({ roofId, observedReadings, lateRecords, forecastSegments, applyLate }) {
  const observed = readingsToSegments(roofId, observedReadings);
  const late = applyLate ? (lateRecords ?? []).map((r) => ({ ...r, roofId })) : [];
  const { canonical, dropped } = canonicalizeTimeline([...observed, ...late, ...forecastSegments]);
  return { canonical, dropped };
}

function forecastOpts(opts) {
  return {
    steps: opts.steps ?? 1500,
    lr: opts.lr ?? 0.35,
    shardCount: opts.shardCount ?? 4,
  };
}

// Per-station inference path. When input.applyLateRecords is true (a rerun
// after the payment has landed), late correction / virtual-resample records are
// folded into the canonical timeline instead of being withheld.
export function runProvisionalPerStation(input) {
  const opts = forecastOpts(input);
  const applyLate = input.applyLateRecords === true;
  const jobs = [];
  for (const roof of input.roofs) {
    // Forecasts train on the authoritative 1-minute meter; the coarser meter is
    // its resampling, not independent energy, and never enters the integral.
    const minuteOnly = roof.minuteReadings ?? roof.readings;
    const series = toSeries(roof.roofId, minuteOnly, "minute");
    const { segments } = forecastRoof(roof.roofId, series, input.cutoffMs, input.tailEndMs, opts);
    const { canonical, dropped } = buildRoofTimeline({
      roofId: roof.roofId,
      observedReadings: roof.readings.filter((r) => r.startMs < input.cutoffMs),
      lateRecords: roof.lateRecords,
      forecastSegments: segments,
      applyLate,
    });
    const { perPartnerKwh, lines } = allocateRoof(
      roof.roofId,
      canonical,
      roof.holdingsTerms,
    );
    jobs.push({ roofId: roof.roofId, canonical, dropped, perPartnerKwh, lines });
  }
  return assembleProvisional(input, jobs);
}

// Mixed-batch inference path: roofs merged, shard-balanced, then the same
// canonicalization and allocation kernel.
export function runProvisionalMixedBatch(input) {
  const opts = forecastOpts(input);
  const applyLate = input.applyLateRecords === true;
  const roofSeries = input.roofs.map((roof) => ({
    roofId: roof.roofId,
    series: toSeries(roof.roofId, roof.minuteReadings ?? roof.readings, "minute"),
  }));
  const forecasts = forecastMixedBatch(roofSeries, input.cutoffMs, input.tailEndMs, opts);

  const allocJobs = input.roofs.map((roof) => {
    const { canonical, dropped } = buildRoofTimeline({
      roofId: roof.roofId,
      observedReadings: roof.readings.filter((r) => r.startMs < input.cutoffMs),
      lateRecords: roof.lateRecords,
      forecastSegments: forecasts.get(roof.roofId).segments,
      applyLate,
    });
    return { roof, canonical, dropped };
  });

  // Allocation across worker-style shards (in-process here; the bench CLI drives
  // the identical shard function across real worker threads).
  const shardCount = Math.max(1, opts.shardCount);
  const size = Math.ceil(allocJobs.length / shardCount);
  const shardResults = [];
  for (let i = 0; i < allocJobs.length; i += size) {
    shardResults.push(
      allocateShard(
        allocJobs.slice(i, i + size).map((j) => ({
          roofId: j.roof.roofId,
          segments: j.canonical,
          terms: j.roof.holdingsTerms,
        })),
      ),
    );
  }
  const { perRoof } = mergeShards(shardResults);

  const jobs = allocJobs.map((j) => ({
    roofId: j.roof.roofId,
    canonical: j.canonical,
    dropped: j.dropped,
    perPartnerKwh: perRoof.get(j.roof.roofId),
    lines: [],
  }));
  return assembleProvisional(input, jobs);
}

function assembleProvisional(input, jobs) {
  const energyByRoof = new Map();
  const holdingsByRoof = new Map();
  const audit = [];
  for (const job of jobs) {
    energyByRoof.set(job.roofId, job.perPartnerKwh);
    const roof = input.roofs.find((r) => r.roofId === job.roofId);
    holdingsByRoof.set(job.roofId, { terms: roof.holdingsTerms });
    audit.push({
      roofId: job.roofId,
      droppedRecords: job.dropped,
      tailCoverage: effectiveCoverage(input.cutoffMs, input.tailEndMs, job.canonical),
      totalCanonicalKwh: totalSegmentEnergy(job.canonical),
    });
  }
  const lines = buildProvisionalLines({
    energyByRoof,
    holdingsByRoof,
    tariff: input.tariff,
    windowStartMs: input.windowStartMs,
    windowEndMs: input.windowEndMs,
  });
  return {
    stage: "provisional",
    billingVersion: input.billingVersion,
    windowStartMs: input.windowStartMs,
    windowEndMs: input.windowEndMs,
    cutoffMs: input.cutoffMs,
    tailEndMs: input.tailEndMs,
    lines,
    audit,
  };
}

// Cross-validation between the two inference paths.
export function crossValidate(a, b, { energyToleranceKwh = 0.005 } = {}) {
  const key = (l) => `${l.roofId}|${l.partnerId}`;
  const bMap = new Map(b.lines.map((l) => [key(l), l]));
  const rows = [];
  let maxEnergyDiff = 0;
  let centMismatches = 0;
  for (const la of a.lines) {
    const lb = bMap.get(key(la));
    if (!lb) throw new Error(`mixed-batch missing line ${key(la)}`);
    const energyDiff = Math.abs(la.estimatedEnergyKwh - lb.estimatedEnergyKwh);
    maxEnergyDiff = Math.max(maxEnergyDiff, energyDiff);
    const centsMatch = la.estimatedAmountCents === lb.estimatedAmountCents;
    if (!centsMatch) centMismatches++;
    rows.push({
      roofId: la.roofId,
      partnerId: la.partnerId,
      perStationEnergyKwh: la.estimatedEnergyKwh,
      mixedBatchEnergyKwh: lb.estimatedEnergyKwh,
      energyDiffKwh: la.estimatedEnergyKwh - lb.estimatedEnergyKwh,
      perStationCents: la.estimatedAmountCents,
      mixedBatchCents: lb.estimatedAmountCents,
      centsMatch,
    });
  }
  return {
    lineCount: rows.length,
    maxEnergyDiffKwh: maxEnergyDiff,
    energyToleranceKwh,
    energyPasses: maxEnergyDiff < energyToleranceKwh,
    centMismatches,
    centsPasses: centMismatches === 0,
    rows,
  };
}

// Final settlement on actual readings and the grid remittance.
export function runFinal(input, provisional) {
  const { perRoof, hourlyByRoof, droppedByRoof } = buildActuals(input);
  const { perRoof: remittanceByRoof, totalCents } = validateRemittance(input.gridLedger);

  const lines = buildFinalLines({
    provisionalLines: provisional.lines.map((l) => ({ ...l, statementId: provisional.statementId })),
    actualEnergyByRoof: perRoof,
    remittanceByRoof,
    tariff: input.tariff,
    windowStartMs: input.windowStartMs,
  });
  const reconciliation = reconcileTotals(lines, totalCents);

  // Hourly ledger check: fold actual segments and compare to the grid ledger's
  // own hourly energy per roof.
  const hourlyChecks = [];
  for (const roof of input.roofs) {
    const gridHourly = input.gridLedger.hourlyByRoof?.[roof.roofId] ?? [];
    const diff = diffHourly(gridHourly, hourlyByRoof.get(roof.roofId) ?? []);
    hourlyChecks.push({ roofId: roof.roofId, maxAbsDiffKwh: diff.maxAbsDiffKwh });
  }

  return {
    stage: "final",
    billingVersion: input.billingVersion,
    statementId: provisional.statementId,
    lines,
    reconciliation,
    hourlyChecks,
    droppedByRoof,
  };
}

function buildActuals(input) {
  const perRoof = new Map();
  const hourlyByRoof = new Map();
  const droppedByRoof = new Map();
  for (const roof of input.roofs) {
    const observed = readingsToSegments(roof.roofId, roof.readings);
    const late = (roof.lateRecords ?? []).map((r) => ({ ...r, roofId: roof.roofId }));
    const { canonical, dropped } = canonicalizeTimeline([...observed, ...late]);
    droppedByRoof.set(roof.roofId, dropped);
    const { perPartnerKwh } = allocateRoof(roof.roofId, canonical, roof.holdingsTerms);
    perRoof.set(roof.roofId, perPartnerKwh);
    hourlyByRoof.set(roof.roofId, foldIntoHourly(canonical));
  }
  return { perRoof, hourlyByRoof, droppedByRoof };
}
