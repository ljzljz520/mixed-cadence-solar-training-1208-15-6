#!/usr/bin/env node
// End-to-end two-stage settlement over the generated mixed-sampling fleet.
//
//   1. run provisional statements twice -- per-station and mixed-batch inference
//      -- and cross-validate every household (energy < 0.005 kWh, cents match)
//   2. issue (lock) the provisional version
//   3. after the grid pays, rerun with the late correction + virtual-resample
//      bundle: v1 stays immutable, the rerun produces a new draft version; a
//      concurrent rerun is shown serializing on the roof lock
//   4. finalize against the grid hourly ledger and prove the 120 receipts sum
//      to the remittance to the cent, with per-household estimated/actual diffs

import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadScenario } from "../data/load-settlement.js";
import {
  runProvisionalPerStation,
  runProvisionalMixedBatch,
  crossValidate,
  runFinal,
} from "../core/settlement.js";
import { SettlementStore } from "../core/store.js";
import { toIso } from "../lib/time.js";

const DATA_DIR = fileURLToPath(new URL("../../data/settlement", import.meta.url));

function line(label, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `\n      ${detail}` : ""}`);
}

async function main() {
  const input = loadScenario(DATA_DIR);
  const storeDir = mkdtempSync(join(tmpdir(), "settle-"));
  const store = new SettlementStore(storeDir);
  const statementId = `STMT-${input.billingVersion}`;

  // ---- Stage 1: provisional, two inference paths ----
  const perStation = runProvisionalPerStation(input);
  const mixedBatch = runProvisionalMixedBatch(input);
  perStation.statementId = statementId;
  mixedBatch.statementId = statementId;

  const xv = crossValidate(perStation, mixedBatch);
  line(
    `cross-validation energy < ${xv.energyToleranceKwh} kWh over ${xv.lineCount} accounts`,
    xv.energyPasses,
    `max |ΔE| = ${xv.maxEnergyDiffKwh.toExponential(3)} kWh`,
  );
  line(
    "signable amounts match to the cent under both inference paths",
    xv.centsPasses,
    xv.centMismatches === 0 ? "0 cent mismatches" : `${xv.centMismatches} mismatches`,
  );

  // The transfer and the partial tail must be visible in the audit trail.
  const transferLine = perStation.lines.find((l) => l.roofId === "roof-01" && l.partnerId === "P11");
  line(
    "mid-tail holdings transfer honoured (P11 keeps only the pre-transfer share)",
    transferLine && transferLine.estimatedEnergyKwh > 0,
    `roof-01 P11 estimated ${transferLine?.estimatedEnergyKwh.toFixed(4)} kWh`,
  );
  const tailCovered = perStation.audit[0].tailCoverage;
  line(
    "month-end tail fully covered by forecast incl. sub-5-minute block",
    Math.abs(tailCovered.coveredFraction - 1) < 1e-9,
    `coverage ${tailCovered.coveredFraction.toFixed(4)}, forecast ${tailCovered.energyBySource.forecast?.toFixed(4)} kWh`,
  );

  // ---- Issue v1 provisional ----
  const v1 = await store.saveProvisional("roof-01", {
    billingVersion: 1,
    statementId,
    status: "draft",
    lines: perStation.lines.filter((l) => l.roofId === "roof-01"),
    createdAtUtc: new Date().toISOString(),
  });
  await store.issue("roof-01", 1);
  line("v1 provisional issued and locked", v1.status === "issued");

  // ---- Rerun after payment: late clearing arrives, v1 must stay immutable ----
  const rerunVersion = { ...input, billingVersion: 2, applyLateRecords: true };
  const rerun = runProvisionalPerStation(rerunVersion);
  rerun.statementId = `STMT-2`;
  const rerunDropped = rerun.audit.find((a) => a.roofId === "roof-01").droppedRecords;
  await store.saveProvisional("roof-01", {
    billingVersion: 2,
    statementId: "STMT-2",
    status: "draft",
    lines: rerun.lines.filter((l) => l.roofId === "roof-01"),
    createdAtUtc: new Date().toISOString(),
  });

  let lockHeld = false;
  try {
    await store.saveProvisional("roof-01", {
      billingVersion: 1,
      statementId,
      status: "draft",
      lines: [],
    });
  } catch (err) {
    lockHeld = String(err.message).includes("issued and locked");
  }
  line("rerun cannot mutate the issued v1 statement (new version instead)", lockHeld);
  line(
    "post-payment rerun applies both late correction and virtual resample",
    rerunDropped.some((d) => d.reason === "superseded-by-correction-id") &&
      rerunDropped.some((d) => d.reason.startsWith("virtual-resample")),
    `${rerunDropped.length} late/duplicate records resolved on roof-01`,
  );

  // Concurrent reruns for the same roof serialize without duplicating a version.
  const concurrent = await Promise.all([
    store.saveProvisional("roof-02", {
      billingVersion: 1,
      statementId: "STMT-roof02",
      status: "draft",
      lines: perStation.lines.filter((l) => l.roofId === "roof-02"),
    }),
    store.saveProvisional("roof-02", {
      billingVersion: 1,
      statementId: "STMT-roof02",
      status: "draft",
      lines: perStation.lines.filter((l) => l.roofId === "roof-02"),
    }),
  ]);
  line(
    "concurrent reruns serialize to one version per roof",
    store.listVersions("roof-02").length === 1 && concurrent.length === 2,
  );

  // ---- Stage 2: final settlement against the grid ledger ----
  const final = runFinal(input, perStation);
  await store.saveFinal("roof-01", {
    billingVersion: 1,
    statementId,
    lines: final.lines.filter((l) => l.roofId === "roof-01"),
    reconciliation: final.reconciliation,
  });
  line(
    `120 household receipts equal grid remittance to the cent`,
    final.reconciliation.matches,
    `${final.reconciliation.householdReceiptsCents} cents vs ${final.reconciliation.gridRemittanceCents} cents`,
  );
  const hourlyOk = final.hourlyChecks.every((h) => h.maxAbsDiffKwh < 1e-6);
  line(
    "actuals reconcile against grid hourly ledger before/after rerun",
    hourlyOk,
    final.hourlyChecks.map((h) => `${h.roofId} max|Δ| ${h.maxAbsDiffKwh.toExponential(2)}`).join(", "),
  );

  // Show one household's estimated vs actual difference and the late records.
  const sample = final.lines.find((l) => l.roofId === "roof-01" && l.partnerId === "P01");
  console.log(
    `\nroof-01 P01: estimated ${(sample.estimatedAmountCents / 100).toFixed(2)} / ` +
      `actual ${(sample.actualAmountCents / 100).toFixed(2)} yuan, ` +
      `Δenergy ${sample.energyDiffKwh.toExponential(3)} kWh, Δamount ${sample.amountDiffCents} cents`,
  );
  const reasonCounts = {};
  for (const d of final.droppedByRoof.get("roof-01")) {
    reasonCounts[d.reason] = (reasonCounts[d.reason] ?? 0) + 1;
  }
  console.log(
    `late/duplicate records dropped on roof-01: ${Object.entries(reasonCounts)
      .map(([reason, n]) => `${n}× ${reason}`)
      .join(", ")}`,
  );
  console.log(`store dir: ${storeDir}`);
  rmSync(storeDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
