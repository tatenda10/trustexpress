import { query } from '../db/connection.js';
import { CYCLE_SECONDS, nextMultiplier, zoneKey } from './zone-fare.js';

export async function readZoneMultiplier(point) {
  const key = zoneKey(point || {});
  if (!key) return 1;
  const [row] = await query(
    `SELECT multiplier FROM pricing_zone_state WHERE zone_key = ?
       AND calculated_at >= CURRENT_TIMESTAMP - INTERVAL 100 SECOND`, [key]
  );
  return Number(row?.multiplier || 1);
}

async function refreshZones() {
  const [settings] = await query('SELECT is_enabled, manual_mode FROM dynamic_pricing_settings WHERE id = 1');
  if (!settings?.is_enabled || settings.manual_mode !== 'automatic') return;
  const zones = await query(
    `SELECT CONCAT(FLOOR(r.pickup_lat * 20), ':', FLOOR(r.pickup_lng * 20)) AS zone_key,
            r.country_code, AVG(r.pickup_lat) AS lat, AVG(r.pickup_lng) AS lng,
            COUNT(DISTINCT r.passenger_user_id) AS requests,
            COUNT(DISTINCT CASE WHEN r.status = 'requested' AND r.driver_user_id IS NULL THEN r.passenger_user_id END) AS waiting,
            SUM(o.accepted) AS accepted, SUM(o.missed) AS missed, AVG(o.minutes) AS minutes
     FROM ride_requests r
     LEFT JOIN (
       SELECT rr.ride_request_id, SUM(rr.accepted_at IS NOT NULL) AS accepted,
              SUM(rr.opened_at IS NOT NULL AND rr.accepted_at IS NULL AND rr.status IN ('declined','expired')) AS missed,
              AVG(CASE WHEN rr.road_distance_source = 'osm' THEN rr.road_duration_minutes END) AS minutes
       FROM ride_request_driver_responses rr JOIN ride_requests recent ON recent.id = rr.ride_request_id
       WHERE recent.requested_at >= CURRENT_TIMESTAMP - INTERVAL 5 MINUTE
       GROUP BY rr.ride_request_id
     ) o ON o.ride_request_id = r.id
     WHERE r.requested_at >= CURRENT_TIMESTAMP - INTERVAL 5 MINUTE
       AND r.status <> 'cancelled'
     GROUP BY zone_key, r.country_code`
  );
  const previous = await query(
    `SELECT zone_key, multiplier FROM pricing_zone_state
     WHERE calculated_at >= CURRENT_TIMESTAMP - INTERVAL 100 SECOND AND multiplier > 1`
  );
  const active = new Map(zones.map(row => [row.zone_key, row]));
  const prices = new Map(previous.map(row => [row.zone_key, Number(row.multiplier)]));
  for (const key of prices.keys()) {
    if (!active.has(key)) active.set(key, { zone_key: key, requests: 0 });
  }
  if (!active.size) return;
  const drivers = await query(
    `SELECT da.current_lat, da.current_lng, COALESCE(u.registration_country_code, 'ZW') AS market
     FROM driver_availability da
     LEFT JOIN users u ON BINARY u.clerk_user_id = BINARY da.driver_user_id
     LEFT JOIN driver_identity di ON BINARY di.driver_user_id = BINARY da.driver_user_id
     WHERE da.is_online = 1 AND da.location_updated_at >= CURRENT_TIMESTAMP - INTERVAL 3 MINUTE
       AND da.current_lat IS NOT NULL AND da.current_lng IS NOT NULL
       AND COALESCE(di.driver_kind, 'standard') <> 'truck'
       AND NOT EXISTS (SELECT 1 FROM ride_requests r WHERE BINARY r.driver_user_id = BINARY da.driver_user_id
         AND r.status IN ('driver_assigned','driver_arrived','in_progress'))
       AND NOT EXISTS (SELECT 1 FROM hire_bookings h WHERE BINARY h.driver_user_id = BINARY da.driver_user_id
         AND h.status IN ('confirmed','driver_arrived','in_progress'))`
  );
  const history = await query(
    `SELECT CONCAT(FLOOR(pickup_lat * 20), ':', FLOOR(pickup_lng * 20)) AS zone_key,
            COUNT(DISTINCT passenger_user_id) AS demand
     FROM ride_requests WHERE requested_at BETWEEN CURRENT_TIMESTAMP - INTERVAL 7 DAY - INTERVAL 5 MINUTE
       AND CURRENT_TIMESTAMP - INTERVAL 7 DAY AND status <> 'cancelled' GROUP BY zone_key`
  );
  const baseline = new Map(history.map(row => [row.zone_key, Number(row.demand)]));
  for (const zone of active.values()) {
    const key = zone.zone_key;
    const available = drivers.filter(driver => driver.market === zone.country_code
      && Math.hypot((driver.current_lat - zone.lat) * 111,
        (driver.current_lng - zone.lng) * 111 * Math.cos(zone.lat * Math.PI / 180)) <= 5).length;
    const multiplier = nextMultiplier(prices.get(key) || 1, {
      requests: Number(zone.requests), available, waiting: Number(zone.waiting || 0),
      accepted: Number(zone.accepted || 0), missed: Number(zone.missed || 0),
      pickupMinutes: Number(zone.minutes || 0), historical: baseline.get(key) || 0,
    });
    // Multiple API workers may run the same cycle. Only one may advance each zone.
    await query(
      `INSERT INTO pricing_zone_state (zone_key, multiplier, request_count, available_count, calculated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE
         multiplier = IF(calculated_at <= CURRENT_TIMESTAMP - INTERVAL 40 SECOND, VALUES(multiplier), multiplier),
         request_count = VALUES(request_count), available_count = VALUES(available_count),
         calculated_at = IF(calculated_at <= CURRENT_TIMESTAMP - INTERVAL 40 SECOND, CURRENT_TIMESTAMP, calculated_at)`,
      [key, multiplier, zone.requests, available]
    );
  }
}

export function startZonePricing() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try { await refreshZones(); }
    catch (error) { console.error('[pricing.zones]', error.message); }
    finally { running = false; }
  }
  tick();
  setInterval(tick, CYCLE_SECONDS * 1000).unref();
}
