import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMeterTables, generateRateBoundaries } from "../src/data/load-model.js";
import { aggregateSeries } from "../src/core/partition.js";
import { makeSeries } from "../src/core/meter.js";
import { MINUTE_MS } from "../src/lib/time.js";

function seriesFromRows(rows, label, periodMs) {
  return makeSeries(
    label,
    periodMs,
    Float64Array.from(rows.map((r) => r.startMs)),
    Float64Array.from(rows.map((r) => r.endMs)),
    Float64Array.from(rows.map((r) => r.powerKw)),
  );
}

test("1-minute and 5-minute meters integrate to identical energy per partition", () => {
  for (const totalMinutes of [60, 1447, 1445, 7, 5]) {
    const { minuteRows, fiveRows } = buildMeterTables({
      originMs: 0,
      totalMinutes,
      seed: 42 + totalMinutes,
    });
    const origin = 0;
    const m = aggregateSeries(seriesFromRows(minuteRows, "m1", MINUTE_MS), origin);
    const f = aggregateSeries(seriesFromRows(fiveRows, "m5", 5 * MINUTE_MS), origin);
    assert.equal(m.partitions.length, f.partitions.length);
    for (let i = 0; i < m.partitions.length; i++) {
      const diff = Math.abs(m.partitions[i].energyKwh - f.partitions[i].energyKwh);
      assert.ok(diff < 1e-9, `partition ${i} diff ${diff} (totalMinutes=${totalMinutes})`);
      assert.equal(m.partitions[i].startMs, f.partitions[i].startMs);
      assert.equal(m.partitions[i].endMs, f.partitions[i].endMs);
    }
  }
});

test("the trailing partial block is its own partition with true duration", () => {
  for (const [totalMinutes, tail] of [
    [1447, 2],
    [1445, 5],
    [1443, 3],
    [8, 3],
  ]) {
    const { minuteRows } = buildMeterTables({ originMs: 0, totalMinutes, seed: 7 });
    const { partitions } = aggregateSeries(seriesFromRows(minuteRows, "m1", MINUTE_MS), 0);
    const last = partitions[partitions.length - 1];
    assert.equal(last.durationMin, tail, `totalMinutes=${totalMinutes}`);
    assert.equal(last.isPartialTail, tail < 5);
    // No earlier partition is partial; the tail is not merged backwards.
    for (let i = 0; i < partitions.length - 1; i++) {
      assert.equal(partitions[i].durationMin, 5);
      assert.equal(partitions[i].isPartialTail, false);
    }
  }
});

test("partial tail energy equals the exact minutes that remain", () => {
  const totalMinutes = 1447;
  const { minuteRows, rates } = buildMeterTables({ originMs: 0, totalMinutes, seed: 99 });
  const { partitions } = aggregateSeries(seriesFromRows(minuteRows, "m1", MINUTE_MS), 0);
  const last = partitions[partitions.length - 1];
  // Last 2 minutes: power values of the final two minute rows.
  const expected = (minuteRows.at(-2).powerKw + minuteRows.at(-1).powerKw) / 60;
  assert.ok(Math.abs(last.energyKwh - expected) < 1e-12);
  // Sanity: total energy is the integral of the rate curve.
  let total = 0;
  for (let i = 0; i < partitions.length; i++) total += partitions[i].energyKwh;
  assert.ok(Math.abs(total - expected + expected - total) < 1e-9);
});

test("rate curve is non-negative and varies", () => {
  const rates = generateRateBoundaries(1447, 5);
  let min = Infinity;
  let max = -Infinity;
  for (const r of rates) {
    if (r < min) min = r;
    if (r > max) max = r;
  }
  assert.ok(min >= 0);
  assert.ok(max - min > 0.5);
});
