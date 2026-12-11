// Settlement-scenario generator.
//
// Produces a fleet of ROOF_COUNT roofs, each with 12 partner accounts (120
// household accounts in total), over a two-day billing window that ends two
// minutes past a 5-minute boundary. Every roof deliberately carries:
//
//   * mixed sampling -- a continuous 1-minute meter for the whole window plus a
//     5-minute meter covering a disjoint earlier span, so both granularities
//     contribute real observed energy without overlapping
//   * a mid-period holdings transfer inside the forecast tail
//   * a trailing sub-5-minute partial block
//   * late records: a true corrected reading and a virtual resample of an
//     interval already covered at 1-minute granularity
//
// All numbers are deterministic and written under data/settlement/.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMeterTables } from "./load-model.js";
import { hashSeed } from "../lib/rng.js";
import { MINUTE_MS, FIVE_MINUTES_MS, HOUR_MS, toIso } from "../lib/time.js";
import { csvLine } from "../lib/csv.js";
import { foldIntoHourly } from "../core/ledger.js";
import { SOURCE } from "../core/timeline.js";
import { roundHalfUpCents, energyToYuan } from "../core/money.js";

const OUT_DIR = fileURLToPath(new URL("../../data/settlement", import.meta.url));
const ROOF_COUNT = 10;
const PARTNERS_PER_ROOF = 12;
const WINDOW_START = Date.UTC(2026, 1, 1, 0, 0, 0); // 2026-02-01T00:00Z
const TOTAL_MINUTES = 2 * 24 * 60 + 2; // 2882: two full days + a 2-minute tail
const FIVE_METER_END = Date.UTC(2026, 1, 2, 0, 0, 0); // 5-minute meter covers day 1 only
const CUTOFF = Date.UTC(2026, 1, 2, 20, 0, 0); // forecast the last 4h02m
const TRANSFER_AT = Date.UTC(2026, 1, 2, 22, 0, 0); // mid-tail holdings transfer
const WINDOW_END = WINDOW_START + TOTAL_MINUTES * MINUTE_MS;
const RATES = [0.38, 0.39, 0.4, 0.41, 0.42, 0.43, 0.4, 0.4, 0.4, 0.4];

function writeCsv(path, header, rows) {
  writeFileSync(path, [header, ...rows.map((r) => csvLine(r))].join("\n") + "\n");
}

// 12 equal shares summing to exactly 10000 bps (11*833 + 837).
function initialBasis() {
  const basis = new Array(PARTNERS_PER_ROOF).fill(833);
  basis[0] = 837;
  return basis;
}

function buildHoldings() {
  const out = {};
  for (let r = 0; r < ROOF_COUNT; r++) {
    const roofId = `roof-${String(r + 1).padStart(2, "0")}`;
    const basis = initialBasis();
    const terms = [];
    for (let p = 0; p < PARTNERS_PER_ROOF; p++) {
      terms.push({
        partnerId: `P${String(p + 1).padStart(2, "0")}`,
        basisPoints: basis[p],
        effectiveFromMs: WINDOW_START,
        effectiveToMs: TRANSFER_AT,
      });
    }
    // Partner 11 transfers its full share to partner 12 at TRANSFER_AT.
    for (let p = 0; p < PARTNERS_PER_ROOF; p++) {
      let bps = basis[p];
      if (p === 10) bps = 0;
      if (p === 11) bps = basis[11] + basis[10];
      if (bps === 0) continue;
      terms.push({
        partnerId: `P${String(p + 1).padStart(2, "0")}`,
        basisPoints: bps,
        effectiveFromMs: TRANSFER_AT,
        effectiveToMs: WINDOW_END,
      });
    }
    out[roofId] = terms;
  }
  return out;
}

function buildRoof(roofIndex) {
  const roofId = `roof-${String(roofIndex + 1).padStart(2, "0")}`;
  const seed = hashSeed(`settlement-${roofId}`);
  const { minuteRows, fiveRows } = buildMeterTables({
    originMs: WINDOW_START,
    totalMinutes: TOTAL_MINUTES,
    seed,
  });

  const minuteHeader = "roof_id,meter_id,period_s,window_start_utc,window_end_utc,power_kw";
  writeCsv(
    join(OUT_DIR, `${roofId}.minute.csv`),
    minuteHeader,
    minuteRows.map((r) => [
      roofId,
      "meter-minute",
      60,
      toIso(r.startMs),
      toIso(r.endMs),
      r.powerKw.toFixed(6),
    ]),
  );

  // Keep only the 5-minute blocks fully inside day 1: a disjoint earlier span.
  const dayFiveRows = fiveRows.filter((r) => r.endMs <= FIVE_METER_END);
  const fiveHeader =
    "roof_id,meter_id,period_s,window_start_utc,window_end_utc,power_kw,is_partial";
  writeCsv(
    join(OUT_DIR, `${roofId}.five-minute.csv`),
    fiveHeader,
    dayFiveRows.map((r) => [
      roofId,
      "meter-five-minute",
      300,
      toIso(r.startMs),
      toIso(r.endMs),
      r.powerKw.toFixed(6),
      r.partial ? 1 : 0,
    ]),
  );

  // Actual energy segments over the whole window, for the grid ledger.
  const actualSegments = minuteRows.map((r) => ({
    roofId,
    startMs: r.startMs,
    endMs: r.endMs,
    energyKwh: (r.powerKw * (r.endMs - r.startMs)) / HOUR_MS,
    source: SOURCE.OBSERVED,
  }));

  return { roofId, minuteRows, dayFiveRows, actualSegments, rate: RATES[roofIndex] };
}

function buildLateRecords(roofs) {
  const out = {};
  for (const { roofId, minuteRows } of roofs) {
    // A true correction of an early 1-minute reading.
    const target = minuteRows[3];
    const correctedPower = target.powerKw * 1.04 + 0.01;
    const correction = {
      recordId: `${roofId}-corr-1`,
      source: SOURCE.CORRECTION,
      supersedesRecordId: `${roofId}-m-3`,
      startMs: target.startMs,
      endMs: target.endMs,
      energyKwh: (correctedPower * (target.endMs - target.startMs)) / HOUR_MS,
      powerKw: correctedPower,
    };
    // A late virtual resample of a span the 1-minute meter already covers; it
    // must add no energy.
    const vrStart = WINDOW_START + 30 * MINUTE_MS;
    const vrEnd = vrStart + FIVE_MINUTES_MS;
    let vrEnergy = 0;
    for (const r of minuteRows) {
      if (r.startMs >= vrStart && r.endMs <= vrEnd) {
        vrEnergy += (r.powerKw * (r.endMs - r.startMs)) / HOUR_MS;
      }
    }
    const virtual = {
      recordId: `${roofId}-vr-1`,
      source: SOURCE.VIRTUAL_RESAMPLE,
      derivedFrom: "meter-minute",
      startMs: vrStart,
      endMs: vrEnd,
      energyKwh: vrEnergy,
    };
    out[roofId] = [correction, virtual];
  }
  return out;
}

// The corrected reading replaces one minute row; reflect that in actual energy
// so the grid ledger and the final timeline agree exactly.
function correctedActualSegments(roofId, minuteRows, late) {
  const correction = late.find((r) => r.source === SOURCE.CORRECTION);
  return minuteRows.map((r, i) => {
    if (r.startMs === correction.startMs && r.endMs === correction.endMs) {
      return {
        roofId,
        startMs: r.startMs,
        endMs: r.endMs,
        energyKwh: correction.energyKwh,
        source: SOURCE.CORRECTION,
      };
    }
    return {
      roofId,
      startMs: r.startMs,
      endMs: r.endMs,
      energyKwh: (r.powerKw * (r.endMs - r.startMs)) / HOUR_MS,
      source: SOURCE.OBSERVED,
    };
  });
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const holdings = buildHoldings();
  const roofs = Array.from({ length: ROOF_COUNT }, (_, i) => buildRoof(i));
  const lateRecords = buildLateRecords(roofs);

  const hourlyByRoof = {};
  const roofPayments = [];
  for (const roof of roofs) {
    const actual = correctedActualSegments(roof.roofId, roof.minuteRows, lateRecords[roof.roofId]);
    const hourly = foldIntoHourly(actual);
    hourlyByRoof[roof.roofId] = hourly;
    const totalKwh = hourly.reduce((acc, b) => acc + b.energyKwh, 0);
    roofPayments.push({
      roofId: roof.roofId,
      energyKwh: totalKwh,
      yuanPerKwh: roof.rate,
      paymentCents: roundHalfUpCents(energyToYuan(totalKwh, roof.rate)),
    });
  }

  const tariff = {
    versions: [
      {
        version: 1,
        effectiveFromMs: WINDOW_START,
        effectiveToMs: WINDOW_END,
        yuanPerKwh: 0.4,
      },
    ],
  };

  const gridLedger = {
    windowStartMs: WINDOW_START,
    windowEndMs: WINDOW_END,
    bucketMs: HOUR_MS,
    hourlyByRoof,
    roofPayments,
  };

  const manifest = {
    roofCount: ROOF_COUNT,
    partnersPerRoof: PARTNERS_PER_ROOF,
    accountCount: ROOF_COUNT * PARTNERS_PER_ROOF,
    windowStartMs: WINDOW_START,
    windowEndMs: WINDOW_END,
    cutoffMs: CUTOFF,
    tailEndMs: WINDOW_END,
    transferAtMs: TRANSFER_AT,
    totalMinutes: TOTAL_MINUTES,
    partialTailMinutes: TOTAL_MINUTES % 5,
    files: Object.fromEntries(
      roofs.map((r) => [
        r.roofId,
        { minute: `${r.roofId}.minute.csv`, fiveMinute: `${r.roofId}.five-minute.csv` },
      ]),
    ),
  };

  writeFileSync(join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(OUT_DIR, "holdings.json"), JSON.stringify(holdings, null, 2) + "\n");
  writeFileSync(join(OUT_DIR, "tariff.json"), JSON.stringify(tariff, null, 2) + "\n");
  writeFileSync(join(OUT_DIR, "late-records.json"), JSON.stringify(lateRecords, null, 2) + "\n");
  writeFileSync(join(OUT_DIR, "grid-ledger.json"), JSON.stringify(gridLedger, null, 2) + "\n");

  const totalCents = roofPayments.reduce((a, r) => a + r.paymentCents, 0);
  console.log(
    `wrote ${ROOF_COUNT} roofs, ${manifest.accountCount} accounts to ${OUT_DIR}\n` +
      `window ${toIso(WINDOW_START)} .. ${toIso(WINDOW_END)} (tail ${toIso(CUTOFF)} .. ), ` +
      `transfer ${toIso(TRANSFER_AT)}, partial tail ${manifest.partialTailMinutes} min\n` +
      `grid remittance total: ${(totalCents / 100).toFixed(2)} yuan (${totalCents} cents)`,
  );
}

main();
