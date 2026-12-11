// Worker entry point. Handles two task types:
//   parse  -- parse a byte range of a meter CSV into flat sample chunks
//   grad   -- accumulate a partial gradient over a contiguous row range
//
// The worker loads the module fresh and only acts on messages, never on data
// taken from the input files as code.

import { parentPort } from "node:worker_threads";
import { parseFileRange } from "./meter.js";
import { shardGradient } from "./model.js";
import { allocateShard } from "./allocate.js";

parentPort.on("message", (msg) => {
  try {
    if (msg.type === "parse") {
      const { path, start, end, columns, skipHeader } = msg.payload;
      const chunk = parseFileRange(path, start, end, columns, skipHeader);
      parentPort.postMessage({
        ok: true,
        result: { ts: chunk.ts, te: chunk.te, ps: chunk.ps },
      });
    } else if (msg.type === "grad") {
      const { x, y, n, dim, weights, rowStart, rowEnd } = msg.payload;
      const grad = shardGradient({ x, y, n, dim }, weights, rowStart, rowEnd);
      parentPort.postMessage({ ok: true, result: grad });
    } else if (msg.type === "alloc") {
      const result = allocateShard(msg.payload.jobs);
      parentPort.postMessage({ ok: true, result });
    } else {
      parentPort.postMessage({ ok: false, error: `unknown task type: ${msg.type}` });
    }
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err && err.stack ? err.stack : err) });
  }
});
