const FALLBACK_CITY_SPEED_KMH = 25;
const FALLBACK_ROAD_DISTANCE_FACTOR = 1.25;

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

export function resolveLiveRouteEstimate({
  directDistanceKm,
  routeDistanceMeters,
  routeDurationSeconds,
  remainingRouteMeters,
  fetchedRouteLengthMeters,
}) {
  const directKm = positiveNumber(directDistanceKm);
  const providerDistanceKm = positiveNumber(routeDistanceMeters) / 1000;
  const providerDurationSeconds = positiveNumber(routeDurationSeconds);
  const remainingMeters = positiveNumber(remainingRouteMeters);
  const fetchedMeters = positiveNumber(fetchedRouteLengthMeters);
  const remainingRatio = fetchedMeters > 0 && remainingMeters > 0
    ? Math.min(1, remainingMeters / fetchedMeters)
    : 1;
  const routedDistanceKm = remainingMeters > 0
    ? remainingMeters / 1000
    : providerDistanceKm * remainingRatio;
  const maximumPlausibleRoadDistanceKm = directKm > 0
    ? Math.max(directKm * 3, directKm + 1.5)
    : Infinity;
  const routeIsPlausible = routedDistanceKm > 0
    && routedDistanceKm <= maximumPlausibleRoadDistanceKm;

  const distanceKm = routeIsPlausible
    ? routedDistanceKm
    : directKm * FALLBACK_ROAD_DISTANCE_FACTOR;
  const routeEtaMinutes = routeIsPlausible && providerDurationSeconds > 0
    ? Math.max(1, Math.round((providerDurationSeconds * remainingRatio) / 60))
    : 0;
  const fallbackEtaMinutes = distanceKm > 0
    ? Math.max(1, Math.ceil((distanceKm / FALLBACK_CITY_SPEED_KMH) * 60))
    : 1;

  return {
    distanceKm,
    etaMinutes: routeEtaMinutes || fallbackEtaMinutes,
    routeIsPlausible,
    remainingRatio,
  };
}
