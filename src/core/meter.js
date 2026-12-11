// Meter series loading and exact interval integration.
//
// A meter record is an explicit interval carrying a constant-power reading:
//   window_start_utc, window_end_utc, power_kw
// Energy over an interval is power_kw * duration / 1h. Keeping the interval
// explicit (rather than inferring it from neighbours) lets the partition builder
// integrate a 1-minute meter and a 5-minute meter identically, and lets any
// prediction point back at the exact raw records it consumed.

import { openSync, readSync, closeSync } from "node:fs";
import { readCsv, parseCsvLine } from "../lib/csv.js";

const REQUIRED = ["window_start_utc", "window_end_utc", "power_kw"];

export function parseIsoMs(text) {
  const t = Date.parse(text);
  if (!Number.isFinite(t)) throw new Error(`invalid timestamp: ${text.trim()}`);
  return t;
}

export function makeSeries(label, periodMs, tStart, tEnd, p, source = null) {
  const n = p.length;
  if (tStart.length !== n || tEnd.length !== n) {
    throw new Error(`series ${label}: length mismatch`);
  }
  for (let i = 0; i < n; i++) {
    if (!(tEnd[i] > tStart[i])) throw new Error(`series ${label}: non-positive interval at row ${i + 1}`);
    if (i > 0 && tStart[i] < tStart[i - 1]) throw new Error(`series ${label}: not sorted at row ${i + 1}`);
  }
  return { label, periodMs, tStart, tEnd, p, source, n };
}

function columnIndex(header) {
  const idx = {};
  for (const c of REQUIRED) {
    const at = header.indexOf(c);
    if (at < 0) throw new Error(`missing column "${c}" (header: ${header.join(",")})`);
    idx[c] = at;
  }
  return idx;
}

// Read just the first non-empty line of a CSV and return its column indices.
export function readHeaderColumns(path) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 16);
    const got = readSync(fd, buf, 0, buf.length, 0);
    let text = buf.toString("utf8", 0, got);
    const nl = text.indexOf("\n");
    const line = nl < 0 ? text : text.slice(0, nl);
    return columnIndex(splitLine(line));
  } finally {
    closeSync(fd);
  }
}

// Split a line, honouring the shared quoted-CSV parser only when needed.
function splitLine(line) {
  if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
  if (line.indexOf('"') < 0) {
    const n = line.length;
    if (n && line.charCodeAt(n - 1) === 13) line = line.slice(0, -1); // \r
    return line.split(",");
  }
  return parseCsvLine(line);
}

// Parse a text chunk that begins exactly at a line start. `columns` is the
// column index map from readHeaderColumns; `skipHeader` is true only for the
// first chunk of a file, whose first line is the header.
export function parseMeterChunk(text, columns, skipHeader) {
  const ts = [];
  const te = [];
  const ps = [];
  const idx = columns;
  let pos = 0;
  let lineNo = 0;
  const len = text.length;
  if (skipHeader) {
    const nl = text.indexOf("\n");
    pos = nl < 0 ? len : nl + 1;
    lineNo = 1;
  }
  while (pos < len) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = len;
    if (nl > pos && !(nl === pos + 1 && text.charCodeAt(pos) === 13)) {
      const line = text.slice(pos, nl);
      const cells = splitLine(line);
      const s = parseIsoMs(cells[idx.window_start_utc]);
      const e = parseIsoMs(cells[idx.window_end_utc]);
      const p = Number(cells[idx.power_kw]);
      if (!Number.isFinite(p)) throw new Error(`non-numeric power at line ${lineNo + 1}`);
      if (!(e > s)) throw new Error(`window_end <= window_start at line ${lineNo + 1}`);
      ts.push(s);
      te.push(e);
      ps.push(p);
    }
    pos = nl + 1;
    lineNo++;
  }
  return { ts, te, ps };
}

// Read [start,end) from a file and parse it. Used inside parse workers.
export function parseFileRange(path, start, end, columns, skipHeader) {
  const fd = openSync(path, "r");
  try {
    const length = end - start;
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const got = readSync(fd, buf, read, length - read, start + read);
      if (got === 0) break;
      read += got;
    }
    return parseMeterChunk(buf.toString("utf8", 0, read), columns, skipHeader);
  } finally {
    closeSync(fd);
  }
}

// Async streaming loader for the CLI/verification path.
export async function loadMeterCsv(path, { label, periodMs }) {
  let idx = null;
  const ts = [];
  const te = [];
  const ps = [];
  let lineNo = 0;
  for await (const { header, cells } of readCsv(path)) {
    if (idx === null) idx = columnIndex(header);
    lineNo++;
    const s = parseIsoMs(cells[idx.window_start_utc]);
    const e = parseIsoMs(cells[idx.window_end_utc]);
    const p = Number(cells[idx.power_kw]);
    if (!Number.isFinite(p)) throw new Error(`line ${lineNo}: non-numeric power`);
    if (!(e > s)) throw new Error(`line ${lineNo}: window_end must be after window_start`);
    ts.push(s);
    te.push(e);
    ps.push(p);
  }
  if (ps.length === 0) throw new Error(`meter file is empty: ${path}`);
  return makeSeries(label, periodMs, Float64Array.from(ts), Float64Array.from(te), Float64Array.from(ps), path);
}

export function seriesAssemble(chunks, label, periodMs, source = null) {
  let total = 0;
  for (const c of chunks) total += c.ts.length;
  const tStart = new Float64Array(total);
  const tEnd = new Float64Array(total);
  const p = new Float64Array(total);
  let at = 0;
  for (const c of chunks) {
    tStart.set(c.ts, at);
    tEnd.set(c.te, at);
    p.set(c.ps, at);
    at += c.ts.length;
  }
  return makeSeries(label, periodMs, tStart, tEnd, p, source);
}


