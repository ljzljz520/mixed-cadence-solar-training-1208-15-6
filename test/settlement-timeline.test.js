import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalizeTimeline, effectiveCoverage, SOURCE } from "../src/core/timeline.js";

const T0 = Date.UTC(2026, 1, 1, 0, 0, 0);
const MIN = 60_000;

function rec(partial) {
  return {
    recordId: `r${Math.random().toString(36).slice(2, 8)}`,
    startMs: T0,
    endMs: T0 + MIN,
    energyKwh: 1,
    source: SOURCE.OBSERVED,
    ...partial,
  };
}

test("a correction supersedes the observed record it targets by id", () => {
  const original = rec({ recordId: "m-3", energyKwh: 1 });
  const correction = rec({
    recordId: "corr-1",
    source: SOURCE.CORRECTION,
    supersedesRecordId: "m-3",
    energyKwh: 1.1,
  });
  const { canonical, dropped } = canonicalizeTimeline([original, correction]);
  assert.equal(canonical.length, 1);
  assert.equal(canonical[0].recordId, "corr-1");
  assert.equal(canonical[0].energyKwh, 1.1);
  assert.deepEqual(dropped.map((d) => d.reason), ["superseded-by-correction-id"]);
});

test("a virtual resample already covered by observed readings adds no energy", () => {
  const observed = [
    rec({ recordId: "m0", startMs: T0, endMs: T0 + MIN, energyKwh: 0.2 }),
    rec({ recordId: "m1", startMs: T0 + MIN, endMs: T0 + 2 * MIN, energyKwh: 0.3 }),
  ];
  const virtual = rec({
    recordId: "vr",
    source: SOURCE.VIRTUAL_RESAMPLE,
    startMs: T0,
    endMs: T0 + 2 * MIN,
    energyKwh: 0.5,
  });
  const { canonical, dropped } = canonicalizeTimeline([...observed, virtual]);
  assert.equal(canonical.length, 2);
  assert.ok(canonical.every((r) => r.source !== SOURCE.VIRTUAL_RESAMPLE));
  assert.ok(dropped.some((d) => d.reason === "virtual-resample-covered-by-observed"));
});

test("a virtual resample of an un-covered gap is retained as the only evidence", () => {
  const observed = [rec({ recordId: "m0", startMs: T0, endMs: T0 + MIN })];
  const virtual = rec({
    recordId: "vr-gap",
    source: SOURCE.VIRTUAL_RESAMPLE,
    startMs: T0 + MIN,
    endMs: T0 + 2 * MIN,
  });
  const { canonical } = canonicalizeTimeline([...observed, virtual]);
  assert.equal(canonical.length, 2);
  assert.ok(canonical.some((r) => r.recordId === "vr-gap"));
});

test("genuinely overlapping real-energy records are rejected, never double-paid", () => {
  const a = rec({ recordId: "a", startMs: T0, endMs: T0 + 2 * MIN });
  const b = rec({ recordId: "b", startMs: T0 + MIN, endMs: T0 + 3 * MIN });
  assert.throws(() => canonicalizeTimeline([a, b]));
});

test("effective coverage reports the covered fraction and source energy", () => {
  const records = [
    rec({ recordId: "m0", startMs: T0, endMs: T0 + MIN, energyKwh: 0.25, source: SOURCE.OBSERVED }),
    rec({
      recordId: "f0",
      startMs: T0 + MIN,
      endMs: T0 + 3 * MIN,
      energyKwh: 0.75,
      source: SOURCE.FORECAST,
    }),
  ];
  const cov = effectiveCoverage(T0, T0 + 4 * MIN, records);
  assert.equal(cov.coveredFraction, 0.75);
  assert.ok(Math.abs(cov.energyKwh - 1) < 1e-12);
  assert.ok(Math.abs(cov.energyBySource[SOURCE.FORECAST] - 0.75) < 1e-12);
});
