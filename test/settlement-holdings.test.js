import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASIS_TOTAL,
  sliceByHoldings,
  weightedEnergy,
  activeHoldingsAt,
  validateHoldings,
} from "../src/core/holdings.js";

const T0 = Date.UTC(2026, 1, 1, 0, 0, 0);
const HOUR = 3_600_000;

function twoStageTerms() {
  // P0/P1 split 60/40 for the first hour, then 40/60 after a transfer.
  return [
    { partnerId: "P0", basisPoints: 6000, effectiveFromMs: T0, effectiveToMs: T0 + HOUR },
    { partnerId: "P1", basisPoints: 4000, effectiveFromMs: T0, effectiveToMs: T0 + HOUR },
    { partnerId: "P0", basisPoints: 4000, effectiveFromMs: T0 + HOUR, effectiveToMs: T0 + 3 * HOUR },
    { partnerId: "P1", basisPoints: 6000, effectiveFromMs: T0 + HOUR, effectiveToMs: T0 + 3 * HOUR },
  ];
}

test("holdings sum to the full roof at every active instant", () => {
  const terms = twoStageTerms();
  assert.doesNotThrow(() => validateHoldings(terms, T0 + 30 * 60_000));
  assert.doesNotThrow(() => validateHoldings(terms, T0 + HOUR + 1));
  assert.throws(() => validateHoldings(terms, T0 - 1));
});

test("slicing cuts exactly at the transfer instant with no overlap or gap", () => {
  const terms = twoStageTerms();
  const pieces = sliceByHoldings(T0, T0 + 2 * HOUR, terms);
  assert.equal(pieces.length, 2);
  assert.deepEqual(
    pieces.map((p) => [p.startMs, p.endMs]),
    [
      [T0, T0 + HOUR],
      [T0 + HOUR, T0 + 2 * HOUR],
    ],
  );
  for (const p of pieces) {
    const basis = p.partners.reduce((a, x) => a + x.basisPoints, 0);
    assert.equal(basis, BASIS_TOTAL);
  }
  // Half-open boundary: at T0+HOUR the new schedule is active.
  assert.equal(activeHoldingsAt(terms, T0 + HOUR).get("P0"), 4000);
});

test("weighted energy reconstructs the whole segment", () => {
  const terms = twoStageTerms();
  const pieces = sliceByHoldings(T0, T0 + 2 * HOUR, terms);
  const segmentEnergy = 10; // kWh over the full 2h interval
  let handed = 0;
  for (const piece of pieces) {
    const pieceEnergy = segmentEnergy * ((piece.endMs - piece.startMs) / (2 * HOUR));
    for (const { basisPoints } of piece.partners) handed += weightedEnergy(pieceEnergy, basisPoints);
  }
  assert.ok(Math.abs(handed - segmentEnergy) < 1e-12);
});

test("a gap in holdings is rejected rather than silently unallocated", () => {
  const terms = [
    { partnerId: "P0", basisPoints: 10000, effectiveFromMs: T0, effectiveToMs: T0 + HOUR },
  ];
  assert.throws(() => sliceByHoldings(T0, T0 + 2 * HOUR, terms));
});
