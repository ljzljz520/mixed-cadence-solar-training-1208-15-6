// Two-stage partner statements.
//
// Stage 1 -- provisional (预结单), issued before the grid payment arrives:
//   the tail is model-forecast energy, folded into the same canonical timeline
//   as observed readings. Each partner's kWh is priced under the tariff version
//   in force and rounded to integer cents with the single rounding rule.
//
// Stage 2 -- final (最终结算), issued once the remittance lands:
//   actual meter energy replaces the forecast. Per-partner amounts are derived
//   by the largest-remainder rule from the roof's actual remittance, so the
//   household receipts sum to the grid payment to the cent. The final statement
//   references the provisional statement id and carries, per household, the
//   exact estimated-vs-actual energy and money difference.
//
// Both stages consume the same tariff and the same rounding rule; only the
// energy source changes.

import { roundHalfUpCents, largestRemainderCents, energyToYuan } from "./money.js";
import { basisAtInstant } from "./holdings.js";
import { NeumaierSum } from "../lib/stats.js";

function tariffFor(tariff, atMs) {
  const matches = tariff.versions
    .filter((v) => v.effectiveFromMs <= atMs && atMs < v.effectiveToMs)
    .sort((a, b) => b.version - a.version);
  if (!matches.length) throw new Error(`no tariff version active at ${new Date(atMs).toISOString()}`);
  return matches[0];
}

// Per-partner statement lines from an allocation result. `energyByRoof` is
// Map(roofId -> Map(partnerId -> kwh)); `windowStart/End` bound the billing
// period used to select the tariff.
export function buildProvisionalLines({ energyByRoof, holdingsByRoof, tariff, windowStartMs, windowEndMs }) {
  const lines = [];
  for (const [roofId, partners] of energyByRoof) {
    const rate = tariffFor(tariff, windowStartMs);
    const basis = holdingsByRoof.get(roofId) ? basisAtInstant(holdingsByRoof.get(roofId).terms, windowStartMs) : {};
    for (const [partnerId, energyKwh] of partners) {
      const basisPoints = basis[partnerId] ?? null;
      const yuan = energyToYuan(energyKwh, rate.yuanPerKwh);
      const amountCents = roundHalfUpCents(yuan);
      lines.push({
        roofId,
        partnerId,
        basisPoints,
        tariffVersion: rate.version,
        yuanPerKwh: rate.yuanPerKwh,
        estimatedEnergyKwh: energyKwh,
        estimatedAmountCents: amountCents,
      });
    }
  }
  lines.sort((a, b) => a.roofId.localeCompare(b.roofId) || a.partnerId.localeCompare(b.partnerId));
  return lines;
}

// Final lines: split each roof's actual remittance across partners by their
// actual allocated energy weights (largest remainder, integer cents). The
// provisional line is attached so the difference is visible on the same record.
export function buildFinalLines({ provisionalLines, actualEnergyByRoof, remittanceByRoof, tariff, windowStartMs }) {
  const provByKey = new Map(provisionalLines.map((l) => [`${l.roofId}|${l.partnerId}`, l]));
  const grouped = new Map();
  for (const [roofId, partners] of actualEnergyByRoof) {
    grouped.set(
      roofId,
      [...partners.entries()].map(([partnerId, energyKwh]) => ({ partnerId, energyKwh })),
    );
  }

  const lines = [];
  for (const [roofId, rows] of grouped) {
    const paymentCents = remittanceByRoof.get(roofId);
    if (paymentCents === undefined) throw new Error(`grid remittance missing for roof ${roofId}`);
    const rate = tariffFor(tariff, windowStartMs);
    const weights = rows.map((r) => r.energyKwh);
    const cents = largestRemainderCents(paymentCents, weights);
    for (let i = 0; i < rows.length; i++) {
      const { partnerId, energyKwh } = rows[i];
      const prov = provByKey.get(`${roofId}|${partnerId}`);
      const finalAmountCents = cents[i];
      lines.push({
        roofId,
        partnerId,
        tariffVersion: rate.version,
        yuanPerKwh: rate.yuanPerKwh,
        actualEnergyKwh: energyKwh,
        actualAmountCents: finalAmountCents,
        provisionalStatementId: prov?.statementId ?? null,
        estimatedEnergyKwh: prov?.estimatedEnergyKwh ?? null,
        estimatedAmountCents: prov?.estimatedAmountCents ?? null,
        energyDiffKwh: prov ? energyKwh - prov.estimatedEnergyKwh : null,
        amountDiffCents: prov ? finalAmountCents - prov.estimatedAmountCents : null,
      });
    }
  }
  lines.sort((a, b) => a.roofId.localeCompare(b.roofId) || a.partnerId.localeCompare(b.partnerId));
  return lines;
}

export function sumCents(lines, key) {
  const s = new NeumaierSum();
  for (const l of lines) s.add(l[key]);
  return s.value();
}

// Reconciliation guard: final household receipts must equal the grid total.
export function reconcileTotals(finalLines, totalRemittanceCents) {
  const total = sumCents(finalLines, "actualAmountCents");
  return {
    householdReceiptsCents: total,
    gridRemittanceCents: totalRemittanceCents,
    matches: total === totalRemittanceCents,
    differenceCents: total - totalRemittanceCents,
  };
}
