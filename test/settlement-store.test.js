import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettlementStore } from "../src/core/store.js";

function draft(version) {
  return {
    billingVersion: version,
    statementId: `STMT-${version}`,
    status: "draft",
    lines: [],
    createdAtUtc: new Date().toISOString(),
  };
}

test("an issued provisional version is locked against later mutation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  const store = new SettlementStore(dir);
  try {
    await store.saveProvisional("roof-01", draft(1));
    await store.issue("roof-01", 1);
    await assert.rejects(() => store.saveProvisional("roof-01", draft(1)), /issued and locked/);
    // A new billing version is still accepted alongside the locked one.
    await store.saveProvisional("roof-01", draft(2));
    const versions = store.listVersions("roof-01");
    assert.deepEqual(
      versions.map((v) => v.billingVersion),
      [1, 2],
    );
    assert.equal(versions[0].status, "issued");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent reruns for one roof serialize to a single version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  const store = new SettlementStore(dir);
  try {
    await Promise.all(
      Array.from({ length: 8 }, () => store.saveProvisional("roof-02", draft(1))),
    );
    assert.equal(store.listVersions("roof-02").length, 1);
    // Different roofs do not block each other.
    await Promise.all([
      store.saveProvisional("roof-03", draft(1)),
      store.saveProvisional("roof-04", draft(1)),
    ]);
    assert.equal(store.listVersions("roof-03").length, 1);
    assert.equal(store.listVersions("roof-04").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("finalization requires an issued provisional and is itself lockable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  const store = new SettlementStore(dir);
  try {
    await store.saveProvisional("roof-05", draft(1));
    await assert.rejects(
      () => store.saveFinal("roof-05", { billingVersion: 1, statementId: "STMT-1", lines: [] }),
      /provisional not issued/,
    );
    await store.issue("roof-05", 1);
    await store.saveFinal("roof-05", {
      billingVersion: 1,
      statementId: "STMT-1",
      lines: [],
      reconciliation: { matches: true },
    });
    await store.issueFinal("roof-05", 1);
    assert.equal(store.getVersion("roof-05", 1).final.status, "issued");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state survives reopening the store (atomic persist + rename)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  try {
    const first = new SettlementStore(dir);
    await first.saveProvisional("roof-06", draft(1));
    await first.issue("roof-06", 1);
    const reopened = new SettlementStore(dir);
    assert.equal(reopened.getVersion("roof-06", 1).status, "issued");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
