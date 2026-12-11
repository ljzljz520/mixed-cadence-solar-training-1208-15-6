#!/usr/bin/env node
// Generate the bundled sample: one roof, two sampling periods (1-minute and
// 5-minute), covering the same span. The span deliberately ends 2 minutes past a
// 5-minute boundary so the 5-minute meter's trailing partial block is visible.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMeterTables } from "../data/load-model.js";
import { MINUTE_MS, toIso } from "../lib/time.js";
import { csvLine } from "../lib/csv.js";
import { hashSeed } from "../lib/rng.js";

const OUT_DIR = fileURLToPath(new URL("../../data", import.meta.url));
const ORIGIN_MS = Date.UTC(2026, 2, 2, 0, 0, 0); // 2026-03-02T00:00:00Z
const TOTAL_MINUTES = 1447; // 289 full 5-min blocks + a 2-minute tail
const SEED = hashSeed("same-roof-sample");
const OFFSET_MIN = 480;
const ROOF_ID = "roof-01";

function fmtUtc(ms) {
  return toIso(ms);
}

function writeMinuteMeter(path, rows) {
  const lines = [
    "roof_id,meter_id,period_s,window_start_utc,window_end_utc,power_kw",
  ];
  for (const r of rows) {
    lines.push(
      csvLine([
        ROOF_ID,
        "meter-minute",
        60,
        fmtUtc(r.startMs),
        fmtUtc(r.endMs),
        fmtNumber(r.powerKw),
      ]),
    );
  }
  writeFileSync(path, lines.join("\n") + "\n");
}

function writeFiveMinuteMeter(path, rows) {
  const lines = [
    "roof_id,meter_id,period_s,window_start_utc,window_end_utc,power_kw,is_partial",
  ];
  for (const r of rows) {
    lines.push(
      csvLine([
        ROOF_ID,
        "meter-five-minute",
        300,
        fmtUtc(r.startMs),
        fmtUtc(r.endMs),
        fmtNumber(r.powerKw),
        r.partial ? 1 : 0,
      ]),
    );
  }
  writeFileSync(path, lines.join("\n") + "\n");
}

function fmtNumber(x) {
  // 6 decimals keeps the written power exact enough that re-reading reproduces
  // the same energy to well below the 0.01 kWh budget.
  return x.toFixed(6);
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const { minuteRows, fiveRows } = buildMeterTables({
    originMs: ORIGIN_MS,
    totalMinutes: TOTAL_MINUTES,
    seed: SEED,
  });

  const minutePath = join(OUT_DIR, "roof-01.minute.csv");
  const fivePath = join(OUT_DIR, "roof-01.five-minute.csv");
  writeMinuteMeter(minutePath, minuteRows);
  writeFiveMinuteMeter(fivePath, fiveRows);

  const endMs = ORIGIN_MS + TOTAL_MINUTES * MINUTE_MS;
  const meta = {
    roofId: ROOF_ID,
    seed: SEED,
    originUtc: fmtUtc(ORIGIN_MS),
    endUtc: fmtUtc(endMs),
    totalMinutes: TOTAL_MINUTES,
    displayOffsetMinutes: OFFSET_MIN,
    minuteRows: minuteRows.length,
    fiveMinuteRows: fiveRows.length,
    partialTailMinutes: TOTAL_MINUTES % 5,
    files: {
      minute: "roof-01.minute.csv",
      fiveMinute: "roof-01.five-minute.csv",
    },
  };
  writeFileSync(join(OUT_DIR, "roof-01.meta.json"), JSON.stringify(meta, null, 2) + "\n");

  console.log(
    `wrote ${minuteRows.length} 1-minute rows and ${fiveRows.length} 5-minute rows ` +
      `(${meta.partialTailMinutes}-minute tail) to ${OUT_DIR}`,
  );
}

main();
