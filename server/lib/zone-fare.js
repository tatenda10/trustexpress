export const MAX_MULTIPLIER = 1.5;
export const CYCLE_SECONDS = 45;

export function zoneKey({ latitude, longitude } = {}) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return `${Math.floor(latitude * 20)}:${Math.floor(longitude * 20)}`;
}

export function nextMultiplier(previous, { requests, available, waiting, accepted, missed, pickupMinutes, historical }) {
  const supply = Math.max(1, available);
  const confidence = Math.min(requests / 4, 1);
  const pressure = Math.max(0, (requests - available) / (requests + supply));
  const backlog = waiting / (requests + supply);
  const rejection = missed / Math.max(5, accepted + missed);
  const delay = Math.min(1, Math.max(0, (pickupMinutes - 5) / 10));
  const trend = Math.min(1, historical / (2 * supply));
  const target = requests && (waiting || requests > available)
    ? Math.round(100 * confidence * (0.32 * pressure + 0.18 * backlog + 0.08 * rejection + 0.06 * delay + 0.04 * trend))
    : 0;
  const current = Math.round((previous - 1) * 100);
  return 1 + Math.max(0, Math.min(50, current + Math.max(-5, Math.min(5, target - current)))) / 100;
}

export function pricedFare(standardFare, multiplier) {
  // Preserve the existing whole-unit base price, not whole-unit increases.
  const base = Math.ceil(standardFare);
  return Math.round(base * Math.round(100 * Math.min(MAX_MULTIPLIER, Math.max(1, multiplier)))) / 100;
}
