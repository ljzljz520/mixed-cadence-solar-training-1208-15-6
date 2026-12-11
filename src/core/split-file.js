// Line-aligned splitting of a file into N byte ranges, so each range can be
// parsed independently. Boundaries are advanced to the next newline, which keeps
// every chunk starting exactly at a line start.

import { openSync, readSync, closeSync, statSync } from "node:fs";

export function splitFile(path, parts) {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  const probe = Buffer.alloc(1);
  const boundaries = [0];
  try {
    for (let k = 1; k < parts; k++) {
      let pos = Math.floor((size * k) / parts);
      // Advance to the next newline so the boundary is a line start.
      while (pos < size) {
        readSync(fd, probe, 0, 1, pos);
        pos++;
        if (probe[0] === 0x0a) break;
      }
      if (pos < size && pos > boundaries[boundaries.length - 1]) boundaries.push(pos);
    }
  } finally {
    closeSync(fd);
  }
  boundaries.push(size);
  const ranges = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    ranges.push({ start: boundaries[i], end: boundaries[i + 1], skipHeader: i === 0 });
  }
  return ranges;
}
