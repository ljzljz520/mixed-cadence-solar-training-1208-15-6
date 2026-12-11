import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerPool } from "../src/core/pool.js";
import { allocateShard, mergeShards, allocateRoof } from "../src/core/allocate.js";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const TRANSFER = T0 + 12 * HOUR;

function termsFor(roofSeed) {
  const basis = new Array(12).fill(833);
  basis[0] = 837;
  const terms = basis.map((b, p) => ({
    partnerId: `P${p}`,
    basisPoints: b,
    effectiveFromMs: T0,
    effectiveToMs: TRANSFER,
  }));
  const after = basis.slice();
  after[0] += after[11];
  after[11] = 0;
  after.forEach((b, p) => {
    if (b === 0) return;
    terms.push({ partnerId: `P${p}`, basisPoints: b, effectiveFromMs: TRANSFER, effectiveToMs: T0 + 24 * HOUR });
  });
  return terms;
}

function makeJobs(roofCount) {
  const jobs = [];
  for (let r = 0; r < roofCount; r++) {
    const roofId = `roof-${r}`;
    const segments = [];
    for (let s = 0; s < 1440; s++) {
      const startMs = T0 + s * MIN;
      segments.push({
        roofId,
        startMs,
        endMs: startMs + MIN,
        energyKwh: 0.4 + ((s * 31 + r * 7) % 50) / 500,
        source: "observed",
      });
    }
    jobs.push({ roofId, segments, terms: termsFor(r) });
  }
  return jobs;
}

test("worker-sharded allocation equals serial allocation to the last bit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "alloc-"));
  const jobs = makeJobs(16);
  const workers = 4;
  const pool = await new WorkerPool(workers).start();
  try {
    const shardSize = Math.ceil(jobs.length / workers);
    const shards = [];
    for (let i = 0; i < jobs.length; i += shardSize) shards.push(jobs.slice(i, i + shardSize));

    const parallel = mergeShards(
      await Promise.all(shards.map((sh) => pool.run("alloc", { jobs: sh }))),
    );
    const serial = mergeShards(shards.map((sh) => allocateShard(sh)));

    assert.equal(parallel.lineCount, serial.lineCount);
    for (const [roofId, partners] of parallel.perRoof) {
      for (const [partnerId, kwh] of partners) {
        assert.equal(kwh, serial.perRoof.get(roofId).get(partnerId), `${roofId}/${partnerId}`);
      }
    }

    // Allocated energy reconstructs each roof's input energy within FP noise.
    for (const job of jobs) {
      const inputEnergy = job.segments.reduce((a, s) => a + s.energyKwh, 0);
      const allocated = [...parallel.perRoof.get(job.roofId).values()].reduce((a, v) => a + v, 0);
      assert.ok(Math.abs(allocated - inputEnergy) < 1e-9);
    }
  } finally {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allocation honors a mid-window transfer at the exact boundary minute", () => {
  const [job] = makeJobs(1);
  const { lines } = allocateRoof(job.roofId, job.segments, job.terms);
  const p11 = lines.filter((l) => l.partnerId === "P11");
  assert.ok(p11.length > 0);
  // P11 holds nothing at or after the transfer.
  assert.ok(p11.every((l) => l.endMs <= TRANSFER));
  // No line crosses the transfer instant.
  assert.ok(lines.every((l) => !(l.startMs < TRANSFER && l.endMs > TRANSFER)));
});
