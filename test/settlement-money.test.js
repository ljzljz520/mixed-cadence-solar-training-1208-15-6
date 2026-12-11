import { test } from "node:test";
import assert from "node:assert/strict";
import { roundHalfUpCents, largestRemainderCents, centsToYuan } from "../src/core/money.js";

test("rounding uses half-up on integer cents, including negatives", () => {
  assert.equal(roundHalfUpCents(2.344), 234);
  assert.equal(roundHalfUpCents(2.345), 235);
  assert.equal(roundHalfUpCents(0.005), 1);
  assert.equal(roundHalfUpCents(0.0049), 0);
  assert.equal(roundHalfUpCents(-2.345), -235);
  assert.equal(centsToYuan(235), 2.35);
});

test("largest-remainder allocation always sums to the total, to the cent", () => {
  for (const [total, weights] of [
    [100, [1, 1, 1]],
    [10, [1, 1, 1]], // 3.33... remainder handling
    [1, [1, 1, 1]], // one cent, three partners
    [25369, [837, 833, 833, 833, 833, 833, 833, 833, 833, 833, 833, 833]],
    [7, [0.5, 0.3, 0.2]],
  ]) {
    const out = largestRemainderCents(total, weights);
    assert.equal(out.reduce((a, b) => a + b, 0), total, `total ${total}`);
    assert.ok(out.every((c) => Number.isInteger(c) && c >= 0));
  }
});

test("largest remainder is deterministic and respects the index tie-break", () => {
  const a = largestRemainderCents(10, [1, 1, 1]);
  const b = largestRemainderCents(10, [1, 1, 1]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, [4, 3, 3]);
});

test("largest remainder rejects non-positive total weight", () => {
  assert.throws(() => largestRemainderCents(100, [0, 0]));
  assert.throws(() => largestRemainderCents(1.5, [1]));
});
