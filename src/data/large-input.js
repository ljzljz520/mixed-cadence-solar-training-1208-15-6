// High-volume ingestion benchmark helper: generate a large minute-level CSV,
// parse it in parallel across worker threads, and report the row count.

import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { WorkerPool } from "../core/pool.js";
import { splitFile } from "../core/split-file.js";
import { readHeaderColumns } from "../core/meter.js";
import { toIso } from "../lib/time.js";
import { mulberry32, gaussian } from "../lib/rng.js";

export async function generateLargeMinuteCsv(path, rowCount, { originMs = Date.UTC(2026, 0, 1, 0, 0, 0), seed = 12345 } = {}) {
  const ws = createWriteStream(path, { highWaterMark: 1 << 20 });
  const rand = mulberry32(seed);
  let ar = 0.0;
  let buf = "roof_id,meter_id,period_s,window_start_utc,window_end_utc,power_kw\n";
  let prevStart = originMs;
  for (let i = 0; i < rowCount; i++) {
    const startMs = originMs + i * 60_000;
    const endMs = startMs + 60_000;
    const s = i % 1440;
    ar = 0.985 * ar + gaussian(rand) * 0.05;
    const daily = 0.6 * Math.sin((2 * Math.PI * (s / 60 - 8)) / 24);
    const p = Math.max(0.05, 1.2 + daily + ar).toFixed(6);
    buf += `bench-roof,meter-minute,60,${toIso(startMs)},${toIso(endMs)},${p}\n`;
    prevStart = startMs;
    if (buf.length > (1 << 20)) {
      ws.write(buf);
      buf = "";
      await once(ws, "drain");
    }
  }
  if (buf.length) ws.write(buf);
  ws.end();
  await once(ws, "finish");
  return { path, rowCount, lastStartMs: prevStart };
}

export async function parallelParseChunks(path, pool, parts) {
  const columns = readHeaderColumns(path);
  const ranges = splitFile(path, parts);
  const chunks = await Promise.all(
    ranges.map((r) =>
      pool.run("parse", { path, start: r.start, end: r.end, columns, skipHeader: r.skipHeader }),
    ),
  );
  return chunks;
}
