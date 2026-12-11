// Streaming CSV reader/writer. Input files are data, not code: everything is parsed
// as text and numbers only, never evaluated.

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export function parseCsvLine(line) {
  if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
  const out = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      out.push(field);
      field = "";
    } else {
      field += c;
    }
  }
  out.push(field);
  return out;
}

// Yields {header, rows} with rows as string arrays. Designed for a plain,
// deterministic format; blank lines are skipped.
export async function* readCsv(path) {
  const stream = createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let header = null;
  let lineNo = 0;
  for await (const line of rl) {
    lineNo++;
    if (line.length === 0) continue;
    const cells = parseCsvLine(line);
    if (header === null) {
      header = cells.map((h) => h.trim());
      continue;
    }
    yield { header, cells, lineNo };
  }
}

export function csvEscape(value) {
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(values) {
  return values.map(csvEscape).join(",");
}
