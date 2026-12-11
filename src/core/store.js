// Versioned statement store with issuance locking.
//
// A provisional statement, once signed (issued), is immutable: a rerun that
// arrives after issuance creates a new billing version alongside it instead of
// overwriting it, so the original estimate stays auditable and the final
// statement can still diff against it.
//
// Concurrency is guarded by an in-process per-roof async mutex. Two reruns for
// the same roof serialize, while different roofs proceed in parallel; this
// lets the acceptance suite fire concurrent before/after-issuance reruns and
// prove neither corrupts nor duplicates a version. State is persisted
// atomically (temp file + rename) as append-only version records.

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";

class AsyncMutex {
  constructor() {
    this.queue = Promise.resolve();
  }
  async run(fn) {
    const release = this.queue.then(() => {});
    let next;
    this.queue = new Promise((resolve) => {
      next = resolve;
    });
    await release;
    try {
      return await fn();
    } finally {
      next();
    }
  }
}

export class SettlementStore {
  constructor(dir) {
    this.dir = dir;
    this.path = join(dir, "settlements.json");
    this.locks = new Map();
    this.state = { roofs: {} };
    if (existsSync(this.path)) this.state = JSON.parse(readFileSync(this.path, "utf8"));
    else mkdirSync(dir, { recursive: true });
  }

  lockFor(roofId) {
    let m = this.locks.get(roofId);
    if (!m) {
      m = new AsyncMutex();
      this.locks.set(roofId, m);
    }
    return m;
  }

  #persist() {
    const tmp = `${this.path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n");
    renameSync(tmp, this.path);
  }

  #roof(roofId) {
    let r = this.state.roofs[roofId];
    if (!r) {
      r = { versions: [] };
      this.state.roofs[roofId] = r;
    }
    return r;
  }

  // Serialize all mutations of one roof and reject an attempt to mutate an
  // already-issued version. Returns the stored record.
  async saveProvisional(roofId, record) {
    return this.lockFor(roofId).run(() => {
      const roof = this.#roof(roofId);
      const existing = roof.versions.find((v) => v.billingVersion === record.billingVersion);
      if (existing?.status === "issued") {
        throw new Error(`roof ${roofId} version ${record.billingVersion} is issued and locked`);
      }
      if (existing) {
        Object.assign(existing, record);
        this.#persist();
        return existing;
      }
      roof.versions.push(record);
      this.#persist();
      return record;
    });
  }

  async issue(roofId, billingVersion) {
    return this.lockFor(roofId).run(() => {
      const roof = this.#roof(roofId);
      const v = roof.versions.find((x) => x.billingVersion === billingVersion);
      if (!v) throw new Error(`unknown version ${billingVersion} for roof ${roofId}`);
      v.status = "issued";
      v.issuedAtUtc = new Date().toISOString();
      this.#persist();
      return v;
    });
  }

  async saveFinal(roofId, record) {
    return this.lockFor(roofId).run(() => {
      const roof = this.#roof(roofId);
      const provisional = roof.versions.find((v) => v.billingVersion === record.billingVersion);
      if (!provisional || provisional.status !== "issued") {
        throw new Error(`cannot finalize ${roofId} v${record.billingVersion}: provisional not issued`);
      }
      if (provisional.final && provisional.final.status === "issued") {
        throw new Error(`roof ${roofId} v${record.billingVersion} final already issued`);
      }
      provisional.final = { ...record, status: provisional.final?.status ?? "draft" };
      this.#persist();
      return provisional.final;
    });
  }

  async issueFinal(roofId, billingVersion) {
    return this.lockFor(roofId).run(() => {
      const v = this.#roof(roofId).versions.find((x) => x.billingVersion === billingVersion);
      if (!v?.final) throw new Error(`no final record for ${roofId} v${billingVersion}`);
      v.final.status = "issued";
      v.final.issuedAtUtc = new Date().toISOString();
      this.#persist();
      return v.final;
    });
  }

  getVersion(roofId, billingVersion) {
    const v = this.state.roofs[roofId]?.versions.find((x) => x.billingVersion === billingVersion);
    return v ? JSON.parse(JSON.stringify(v)) : null;
  }

  listVersions(roofId) {
    return (this.state.roofs[roofId]?.versions ?? []).map((v) => ({
      billingVersion: v.billingVersion,
      status: v.status,
      finalStatus: v.final?.status ?? null,
    }));
  }
}
