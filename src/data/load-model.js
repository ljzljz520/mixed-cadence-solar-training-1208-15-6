// Synthetic but physically-plausible roof load.
//
// The load is defined as a continuous piecewise-linear function of time whose
// control points sit on minute boundaries. Both meters are exact integrals of
// that same function:
//
//   1-minute meter row m   : average power over [m, m+1)  = (P[m]+P[m+1])/2
//   5-minute meter row b   : average power over [b, b+5)  = mean of the 5 minute
//                            averages above (plus a short final interval if the
//                            series does not end on a 5-minute boundary)
//
// Because integrals add, the 5-minute rows are *exactly* the integral of the
// 1-minute rows over the same span. That is what "aligned" means here: a
// per-partition energy comparison must agree to floating-point noise.

import { mulberry32, gaussian } from "../lib/rng.js";
import { MINUTE_MS } from "../lib/time.js";

export function generateRateBoundaries(totalMinutes, seed) {
  const rand = mulberry32(seed);
  const n = totalMinutes + 1;
  const out = new Float64Array(n);
  let ar = 0;
  // Deterministic HVAC duty-cycle episodes.
  let hvacLeft = 0;
  let hvacLevel = 0;
  for (let i = 0; i < n; i++) {
    const minuteOfDay = i % 1440;
    const hour = minuteOfDay / 60;
    const daily = 0.55 * Math.sin((2 * Math.PI * (hour - 8)) / 24);
    // Two mild occupancy bumps (morning and evening).
    const morning = 0.35 * Math.exp(-Math.pow((hour - 7.5) / 1.6, 2));
    const evening = 0.75 * Math.exp(-Math.pow((hour - 19.0) / 2.2, 2));
    const weekend = Math.floor(i / 1440) % 7 >= 5 ? 0.12 : 0;

    ar = 0.985 * ar + gaussian(rand) * 0.05;

    if (hvacLeft <= 0 && rand() < 0.0008) {
      hvacLeft = 4 + Math.floor(rand() * 18);
      hvacLevel = 0.6 + rand() * 1.1;
    }
    let hvac = 0;
    if (hvacLeft > 0) {
      hvac = hvacLevel;
      hvacLeft--;
    }

    const value = 1.15 + daily + morning + evening + weekend + ar + hvac;
    out[i] = Math.max(0.05, value);
  }
  return out;
}

export function minutesToPower(minutePower) {
  return minutePower;
}

// Build the two meter tables for the same roof.
//   originMs       : start of the series, must align to a minute boundary
//   totalMinutes   : total span in minutes (a trailing partial 5-minute block
//                    is produced if not divisible by 5)
export function buildMeterTables({ originMs, totalMinutes, seed }) {
  const rates = generateRateBoundaries(totalMinutes, seed);
  const minutePower = new Float64Array(totalMinutes);
  for (let m = 0; m < totalMinutes; m++) {
    minutePower[m] = (rates[m] + rates[m + 1]) / 2;
  }

  const minuteRows = new Array(totalMinutes);
  for (let m = 0; m < totalMinutes; m++) {
    const startMs = originMs + m * MINUTE_MS;
    minuteRows[m] = {
      startMs,
      endMs: startMs + MINUTE_MS,
      powerKw: minutePower[m],
    };
  }

  const fiveRows = [];
  let m = 0;
  while (m < totalMinutes) {
    const span = Math.min(5, totalMinutes - m);
    let sum = 0;
    for (let k = 0; k < span; k++) sum += minutePower[m + k];
    const startMs = originMs + m * MINUTE_MS;
    fiveRows.push({
      startMs,
      endMs: startMs + span * MINUTE_MS,
      powerKw: sum / span,
      partial: span < 5,
    });
    m += span;
  }

  return { minuteRows, fiveRows, minutePower, rates };
}
