// Load a generated settlement scenario from data/settlement/ into the input
// shape the settlement orchestration expects. Files are data, parsed as text.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCsvLine } from "../lib/csv.js";
import { parseIsoMs } from "../core/meter.js";
import { SOURCE } from "../core/timeline.js";

function readJson(dir, name) {
  return JSON.parse(readFileSync(join(dir, name), "utf8"));
}

function parseMeterCsv(path, { recordIdPrefix, source }) {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n").filter((l) => l.length > 0);
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const col = (name) => header.indexOf(name);
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const c = parseCsvLine(lines[i]);
    const startMs = parseIsoMs(c[col("window_start_utc")]);
    const endMs = parseIsoMs(c[col("window_end_utc")]);
    const powerKw = Number(c[col("power_kw")]);
    out.push({
      recordId: `${recordIdPrefix}-m-${i - 1}`,
      startMs,
      endMs,
      powerKw,
      periodMs: endMs - startMs,
      source,
    });
  }
  return out;
}

export function loadScenario(dir) {
  const manifest = readJson(dir, "manifest.json");
  const holdings = readJson(dir, "holdings.json");
  const tariff = readJson(dir, "tariff.json");
  const lateRecords = readJson(dir, "late-records.json");
  const gridLedger = readJson(dir, "grid-ledger.json");

  const roofs = [];
  for (const roofId of Object.keys(manifest.files).sort()) {
    const files = manifest.files[roofId];
    // The 1-minute meter is the authoritative reading; the 5-minute meter is a
    // coarser resampling of the same curve and enters the timeline as virtual
    // records so canonicalization drops any energy it already covers.
    const minute = parseMeterCsv(join(dir, files.minute), {
      recordIdPrefix: roofId,
      source: SOURCE.OBSERVED,
    });
    const five = parseMeterCsv(join(dir, files.fiveMinute), {
      recordIdPrefix: `${roofId}-5`,
      source: SOURCE.VIRTUAL_RESAMPLE,
    });
    // The merged mixed-sampling stream: both granularities, time-sorted.
    const readings = [...five, ...minute].sort((a, b) => a.startMs - b.startMs);
    roofs.push({
      roofId,
      readings,
      minuteReadings: minute,
      fiveReadings: five,
      holdingsTerms: holdings[roofId],
      lateRecords: lateRecords[roofId] ?? [],
    });
  }

  return {
    billingVersion: 1,
    windowStartMs: manifest.windowStartMs,
    windowEndMs: manifest.windowEndMs,
    cutoffMs: manifest.cutoffMs,
    tailEndMs: manifest.tailEndMs,
    roofs,
    tariff,
    gridLedger,
    manifest,
  };
}
