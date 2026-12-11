#!/usr/bin/env node
// Allocation throughput benchmark for the settlement backend.
//
// Builds TARGET_LINES revenue allocation records spread across roofs whose
// holdings contain a mid-period transfer, then runs the same sharded kernel the
// mixed-batch inference path uses, across a 4-worker pool. The budget is the
// production requirement: 500k allocation records under 1.8 s on 4 cores.
//
// A serial timing of the identical kernel is printed alongside, so the speed-up
// and the numeric agreement are both visible. Run:
//   taskset -c 0-3 node src/cli/bench-settlement.js --lines 500000

import { WorkerPool, availableWorkers } from "../core/pool.js";
import { allocateShard, mergeShards, allocateRoof } from "../core/allocate.js";
import { NeumaierSum } from "../lib/stats.js";
import { MINUTE_MS } from "../lib/time.js";

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  return process.argv[at + 1];
}

const TARGET_LINES = Number(arg("lines", 500_000));
const BUDGET_SEC = Number(arg("budget", 1.8));
const PARTNERS = 12;
const SEGMENTS_PER_ROOF = 1440; // one full day of minute segments
const ORIGIN = Date.UTC(2026, 0, 1, 0, 0, 0);
const TRANSFER = ORIGIN + 12 * 60 * MINUTE_MS;

// A segment before the transfer fans out to 12 partners; one after it to 11.
const LINES_PER_ROOF = 720 * PARTNERS + 720 * (PARTNERS - 1);
const ROOFS = Math.max(1, Math.ceil(TARGET_LINES / LINES_PER_ROOF));

function buildJobs() {
  const spanEnd = ORIGIN + 24 * 60 * MINUTE_MS;
  const jobs = [];
  for (let r = 0; r < ROOFS; r++) {
    const roofId = `roof-${r}`;
    // 12 equal shares: 11*833 + 837 = 10000.
    const basisA = new Array(PARTNERS).fill(833);
    basisA[0] = 837;
    const terms = [];
    for (let p = 0; p < PARTNERS; p++) {
      terms.push({
        partnerId: `P${p}`,
        basisPoints: basisA[p],
        effectiveFromMs: ORIGIN,
        effectiveToMs: TRANSFER,
      });
    }
    // After the transfer partner 11's share moves to partner 0.
    const basisB = basisA.slice();
    basisB[0] += basisB[11];
    basisB[11] = 0;
    for (let p = 0; p < PARTNERS; p++) {
      if (basisB[p] === 0) continue;
      terms.push({
        partnerId: `P${p}`,
        basisPoints: basisB[p],
        effectiveFromMs: TRANSFER,
        effectiveToMs: spanEnd,
      });
    }
    const segments = [];
    for (let s = 0; s < SEGMENTS_PER_ROOF; s++) {
      const startMs = ORIGIN + s * MINUTE_MS;
      segments.push({
        roofId,
        startMs,
        endMs: startMs + MINUTE_MS,
        energyKwh: 0.5 + ((s * 37 + r * 13) % 100) / 1000,
        source: "observed",
      });
    }
    jobs.push({ roofId, segments, terms });
  }
  return jobs;
}

function totalLines(jobs) {
  let n = 0;
  for (const job of jobs) n += allocateRoof(job.roofId, job.segments, job.terms).lines.length;
  return n;
}

function shardJobs(jobs, count) {
  const shards = Array.from({ length: count }, () => []);
  const load = new Array(count).fill(0);
  for (const job of jobs) {
    let target = 0;
    for (let i = 1; i < count; i++) if (load[i] < load[target]) target = i;
    shards[target].push(job);
    load[target] += job.segments.length;
  }
  return shards;
}

function energyTotal(perRoof) {
  const s = new NeumaierSum();
  for (const partners of perRoof.values()) for (const v of partners.values()) s.add(v);
  return s.value();
}

async function main() {
  const jobs = buildJobs();
  const expectedLines = totalLines(jobs);
  const workers = Math.min(4, availableWorkers());
  const pool = await new WorkerPool(workers).start();
  const shards = shardJobs(jobs, workers);

  // Warm the pool so worker spawn cost stays out of the measured kernel.
  await pool.run("alloc", { jobs: [{ roofId: "warm", segments: [], terms: [] }] }).catch(() => {});

  let t0 = performance.now();
  const parallelResults = await Promise.all(shards.map((sh) => pool.run("alloc", { jobs: sh })));
  const parallelMs = performance.now() - t0;
  const parallel = mergeShards(parallelResults);

  t0 = performance.now();
  const serialResults = shards.flatMap((sh) => [allocateShard(sh)]);
  const serialMs = performance.now() - t0;
  const serial = mergeShards(serialResults);

  await pool.close();

  let maxEnergyDiff = 0;
  for (const [roofId, partners] of parallel.perRoof) {
    for (const [partnerId, kwh] of partners) {
      maxEnergyDiff = Math.max(maxEnergyDiff, Math.abs(kwh - serial.perRoof.get(roofId).get(partnerId)));
    }
  }

  const parallelSec = parallelMs / 1000;
  const report = {
    targetLines: TARGET_LINES,
    measuredLines: parallel.lineCount,
    expectedLines,
    roofs: ROOFS,
    workers,
    budgetSec: BUDGET_SEC,
    parallelSec: +parallelSec.toFixed(4),
    serialSec: +(serialMs / 1000).toFixed(4),
    speedup: +(serialMs / parallelMs).toFixed(2),
    parallelTotalKwh: +energyTotal(parallel.perRoof).toFixed(6),
    serialTotalKwh: +energyTotal(serial.perRoof).toFixed(6),
    maxPerPartnerEnergyDiffKwh: maxEnergyDiff,
    passes: parallelSec < BUDGET_SEC && parallel.lineCount === expectedLines,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.passes) {
    console.error(`\nBUDGET FAILED: ${parallelSec}s >= ${BUDGET_SEC}s or line count mismatch`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
