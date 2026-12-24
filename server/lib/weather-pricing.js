const cache = new Map();
const pending = new Map();
const TTL_MS = 10 * 60 * 1000;
let day = '';
let calls = 0;

export function isRainWeather(payload) {
  return Array.isArray(payload?.weather) && payload.weather.some((condition) =>
    (condition?.id >= 200 && condition?.id < 400) || (condition?.id >= 500 && condition?.id < 600)
  );
}

export async function getPickupRain(coordinate) {
  const apiKey = process.env.OPENWEATHER_API_KEY;
  const { latitude, longitude } = coordinate || {};
  if (!apiKey || !Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const lat = latitude.toFixed(2);
  const lon = longitude.toFixed(2);
  const key = `${lat},${lon}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rain;
  if (pending.has(key)) return pending.get(key);
  const today = new Date().toISOString().slice(0, 10);
  if (day !== today) { day = today; calls = 0; }
  if (calls >= 1000) return null;
  calls += 1;
  const request = (async () => {
    let rain = null;
    try {
      const params = new URLSearchParams({ lat, lon, appid: apiKey });
      const response = await fetch(`https://api.openweathermap.org/data/2.5/weather?${params}`, {
        signal: AbortSignal.timeout(2500),
      });
      if (response.ok) {
        const payload = await response.json();
        if (Array.isArray(payload.weather) && payload.weather.length
          && Math.abs(Date.now() / 1000 - Number(payload.dt)) <= 3600) rain = isRainWeather(payload);
      }
      console.log('[pricing.weather]', { cell: key, rain, status: response.status });
    } catch {
      console.warn('[pricing.weather] unavailable', { cell: key });
    }
    if (cache.size >= 2000) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), rain });
    return rain;
  })().finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
