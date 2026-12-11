import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadScenario } from "../src/data/load-settlement.js";
import {
  runProvisionalPerStation,
  runProvisionalMixedBatch,
  crossValidate,
  runFinal,
} from "../src/core/settlement.js";

const DATA_DIR = fileURLToPath(new URL("../data/settlement", import.meta.url));
const GEN = fileURLToPath(new URL("../src/data/gen-settlement.js", import.meta.url));

test.before(() => {
  // Regenerate so the suite is self-contained even on a clean checkout.
  execFileSync(process.execPath, [GEN], { stdio: "ignore" });
});

function scenario() {
  return loadScenario(DATA_DIR);
}

test("both inference paths agree within 0.005 kWh and to the cent for all 120 accounts", () => {
  const input = scenario();
  const perStation = runProvisionalPerStation(input);
  const mixedBatch = runProvisionalMixedBatch(input);
  assert.equal(perStation.lines.length, 120);
  assert.equal(mixedBatch.lines.length, 120);

  const xv = crossValidate(perStation, mixedBatch);
  assert.ok(xv.energyPasses, `max energy diff ${xv.maxEnergyDiffKwh} >= 0.005`);
  assert.ok(xv.centsPasses, `${xv.centMismatches} cent mismatches`);
  assert.equal(xv.lineCount, 120);
});

test("the same tariff and rounding rule produce identical cents on both paths", () => {
  const input = scenario();
  const a = runProvisionalPerStation(input);
  const b = runProvisionalMixedBatch(input);
  const key = (l) => `${l.roofId}|${l.partnerId}`;
  const bMap = new Map(b.lines.map((l) => [key(l), l]));
  for (const la of a.lines) {
    const lb = bMap.get(key(la));
    assert.equal(la.tariffVersion, lb.tariffVersion);
    assert.equal(la.yuanPerKwh, lb.yuanPerKwh);
    assert.equal(la.estimatedAmountCents, lb.estimatedAmountCents);
  }
});

test("mid-tail transfer splits P11/P12 shares on the effective date", () => {
  const input = scenario();
  const result = runProvisionalPerStation(input);
  const p11 = result.lines.find((l) => l.partnerId === "P11");
  const p12 = result.lines.find((l) => l.partnerId === "P12");
  // P11 still earns the pre-transfer portion; P12 earns its own plus the
  // transferred post-transfer portion, so P12 must exceed P11 per roof.
  const byRoof11 = new Map(result.lines.filter((l) => l.partnerId === "P11").map((l) => [l.roofId, l]));
  const byRoof12 = new Map(result.lines.filter((l) => l.partnerId === "P12").map((l) => [l.roofId, l]));
  for (const roofId of byRoof11.keys()) {
    assert.ok(byRoof12.get(roofId).estimatedEnergyKwh > byRoof11.get(roofId).estimatedEnergyKwh);
  }
  assert.ok(p11.estimatedEnergyKwh > 0);
  assert.ok(p12.estimatedEnergyKwh > 0);
});

test("the sub-5-minute tail is forecast with its true duration and full coverage", () => {
  const input = scenario();
  const result = runProvisionalPerStation(input);
  for (const audit of result.audit) {
    assert.ok(Math.abs(audit.tailCoverage.coveredFraction - 1) < 1e-9);
    assert.ok(audit.tailCoverage.energyBySource.forecast > 0);
  }
  assert.equal(input.manifest.partialTailMinutes, 2);
});

test("final receipts of the 120 accounts equal the grid remittance exactly", () => {
  const input = scenario();
  const provisional = runProvisionalPerStation(input);
  const final = runFinal(input, provisional);
  assert.equal(final.lines.length, 120);
  assert.equal(
    final.reconciliation.householdReceiptsCents,
    final.reconciliation.gridRemittanceCents,
  );
  assert.equal(final.reconciliation.differenceCents, 0);
  assert.ok(final.lines.every((l) => l.amountDiffCents !== null));
});

test("late correction replaces energy and virtual resample adds none", () => {
  const input = scenario();
  const provisional = runProvisionalPerStation(input);
  const final = runFinal(input, provisional);
  for (const [roofId, dropped] of final.droppedByRoof) {
    const reasons = dropped.map((d) => d.reason);
    assert.ok(
      reasons.includes("superseded-by-correction-id"),
      `${roofId} missing correction supersession`,
    );
    assert.ok(
      reasons.some((r) => r.startsWith("virtual-resample")),
      `${roofId} virtual resample not de-duplicated`,
    );
  }
});

test("late clearing is withheld until the post-payment rerun explicitly applies it", () => {
  const input = scenario();
  const first = runProvisionalPerStation(input);
  assert.ok(
    first.audit.every((a) => a.droppedRecords.every((d) => !d.reason.startsWith("superseded"))),
    "first provisional run must not apply corrections",
  );
  const rerun = runProvisionalPerStation({ ...input, applyLateRecords: true });
  assert.ok(
    rerun.audit.some((a) => a.droppedRecords.some((d) => d.reason === "superseded-by-correction-id")),
    "post-payment rerun must supersede the corrected reading",
  );
  // Both inference paths honour the same late-data switch.
  const rerunMixed = runProvisionalMixedBatch({ ...input, applyLateRecords: true });
  assert.ok(
    rerunMixed.audit.some((a) =>
      a.droppedRecords.some((d) => d.reason === "superseded-by-correction-id"),
    ),
  );
});

test("final hourly buckets reconcile against the grid ledger within FP noise", () => {
  const input = scenario();
  const provisional = runProvisionalPerStation(input);
  const final = runFinal(input, provisional);
  for (const check of final.hourlyChecks) {
    assert.ok(check.maxAbsDiffKwh < 1e-6, `${check.roofId} diff ${check.maxAbsDiffKwh}`);
  }
});

test("each final line points back at its roof and the provisional billing version", () => {
  const input = scenario();
  const provisional = runProvisionalPerStation(input);
  provisional.statementId = "STMT-1";
  const final = runFinal(input, provisional);
  for (const line of final.lines) {
    assert.equal(line.provisionalStatementId, "STMT-1");
    assert.ok(line.estimatedAmountCents !== null);
    assert.ok(Number.isInteger(line.actualAmountCents));
  }
});
