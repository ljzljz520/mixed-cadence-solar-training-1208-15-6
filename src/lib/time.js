// Absolute-time helpers. Every timestamp in this project is epoch milliseconds (UTC).
// Partitions are anchored on a fixed grid so a 1-minute and a 5-minute meter can be
// aligned without any calendar/DST ambiguity.

export const MINUTE_MS = 60_000;
export const FIVE_MINUTES_MS = 5 * MINUTE_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export function floorToGrid(ms, gridMs = FIVE_MINUTES_MS) {
  return Math.floor(ms / gridMs) * gridMs;
}

export function ceilToGrid(ms, gridMs = FIVE_MINUTES_MS) {
  return Math.ceil(ms / gridMs) * gridMs;
}

export function bucketIndex(ms, originMs, gridMs = FIVE_MINUTES_MS) {
  return Math.floor((ms - originMs) / gridMs);
}

export function toIso(ms) {
  return new Date(ms).toISOString();
}

// "YYYY-MM-DD HH:mm:ss" at a fixed offset, for human display.
export function formatOffset(ms, offsetMinutes = 480) {
  const d = new Date(ms + offsetMinutes * MINUTE_MS);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  );
}

export function offsetLabel(offsetMinutes = 480) {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function durationMinutes(startMs, endMs) {
  return (endMs - startMs) / MINUTE_MS;
}

// Round a kW reading's energy over a duration, in kWh.
export function powerToEnergyKwh(powerKw, durationMs) {
  return powerKw * (durationMs / HOUR_MS);
}
