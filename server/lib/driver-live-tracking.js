import crypto from 'crypto';
import { query } from '../db/connection.js';
import { fetchCachedDirections } from './maps-directions.js';
import { emitHireBookingUpdated, emitRideStatusToPassenger } from './realtime.js';
import { mapHireDriverStage, mapHirePassengerStage } from './hire.js';

const MAX_ACCURACY_METERS = Math.max(50, Number(process.env.DRIVER_LOCATION_MAX_ACCURACY_METERS || 200));
const MAX_DEVICE_AGE_MS = Math.max(30_000, Number(process.env.DRIVER_LOCATION_MAX_DEVICE_AGE_MS || 120_000));
const MAX_FUTURE_SKEW_MS = 30_000;
const MAX_SPEED_MPS = Math.max(40, Number(process.env.DRIVER_LOCATION_MAX_SPEED_MPS || 70));
const MAX_IMPLIED_SPEED_MPS = Math.max(MAX_SPEED_MPS, Number(process.env.DRIVER_LOCATION_MAX_IMPLIED_SPEED_MPS || 90));
const ROUTE_REFRESH_MS = Math.max(15_000, Number(process.env.DRIVER_TRACKING_ROUTE_REFRESH_MS || 25_000));
const ACTIVE_CONTEXT_CACHE_MS = 4_000;
const MAP_MATCH_MAX_DISTANCE_METERS = Math.max(30, Number(process.env.DRIVER_MAP_MATCH_MAX_DISTANCE_METERS || 100));

const latestLocationCache = new Map();
const activeContextCache = new Map();
const routeContextCache = new Map();
const routeRefreshInFlight = new Map();

function routeContextKey(context) {
  const target = normalizeCoordinate(context?.target);
  const targetKey = target
    ? `${target.latitude.toFixed(5)},${target.longitude.toFixed(5)}`
    : 'no-target';
  return `${context?.type || 'none'}:${context?.id || 'none'}:${String(context?.status || '').toLowerCase()}:${targetKey}`;
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeCoordinate(value) {
  const latitude = nullableNumber(value?.latitude ?? value?.lat);
  const longitude = nullableNumber(value?.longitude ?? value?.lng ?? value?.lon);
  if (latitude === null || longitude === null) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function toRadians(value) {
  return (value * Math.PI) / 180;
}

function distanceMeters(start, end) {
  if (!start || !end) return 0;
  const radius = 6371000;
  const dLat = toRadians(end.latitude - start.latitude);
  const dLng = toRadians(end.longitude - start.longitude);
  const lat1 = toRadians(start.latitude);
  const lat2 = toRadians(end.latitude);
  const a = Math.sin(dLat / 2) ** 2
    + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * radius * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeHeading(value) {
  const heading = nullableNumber(value);
  if (heading === null || heading < 0) return null;
  return ((heading % 360) + 360) % 360;
}

function decodePolyline(encoded, precision = 5) {
  if (!encoded) return [];
  let index = 0;
  let latitude = 0;
  let longitude = 0;
  const coordinates = [];
  const factor = 10 ** precision;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index <= encoded.length);
    latitude += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index <= encoded.length);
    longitude += (result & 1) ? ~(result >> 1) : (result >> 1);
    coordinates.push({ latitude: latitude / factor, longitude: longitude / factor });
  }
  return coordinates;
}

function projectToSegment(point, start, end) {
  const latitudeScale = 111_320;
  const longitudeScale = Math.max(1, Math.cos(toRadians(point.latitude)) * 111_320);
  const startX = (start.longitude - point.longitude) * longitudeScale;
  const startY = (start.latitude - point.latitude) * latitudeScale;
  const endX = (end.longitude - point.longitude) * longitudeScale;
  const endY = (end.latitude - point.latitude) * latitudeScale;
  const dx = endX - startX;
  const dy = endY - startY;
  const lengthSquared = dx * dx + dy * dy;
  const ratio = lengthSquared > 0
    ? Math.max(0, Math.min(1, -((startX * dx) + (startY * dy)) / lengthSquared))
    : 0;
  const x = startX + ratio * dx;
  const y = startY + ratio * dy;
  return {
    coordinate: {
      latitude: point.latitude + (y / latitudeScale),
      longitude: point.longitude + (x / longitudeScale),
    },
    distanceMeters: Math.sqrt(x * x + y * y),
  };
}

function snapToRoute(point, routeCoordinates) {
  if (!point || !Array.isArray(routeCoordinates) || routeCoordinates.length < 2) return null;
  let nearest = null;
  for (let index = 1; index < routeCoordinates.length; index += 1) {
    const projected = projectToSegment(point, routeCoordinates[index - 1], routeCoordinates[index]);
    if (!nearest || projected.distanceMeters < nearest.distanceMeters) nearest = projected;
  }
  if (!nearest || nearest.distanceMeters > MAP_MATCH_MAX_DISTANCE_METERS) return null;
  return nearest;
}

async function loadActiveContext(driverUserId) {
  const cached = activeContextCache.get(driverUserId);
  if (cached && Date.now() - cached.loadedAt < ACTIVE_CONTEXT_CACHE_MS) return cached.context;

  const [availability] = await query(
    `SELECT is_online FROM driver_availability WHERE driver_user_id = ? LIMIT 1`,
    [driverUserId]
  );
  const [ride] = await query(
    `SELECT id, passenger_user_id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, route_polyline
     FROM ride_requests
     WHERE driver_user_id = ?
       AND status IN ('driver_assigned', 'driver_arrived', 'in_progress')
     ORDER BY COALESCE(started_at, arrived_at, assigned_at, requested_at) DESC, id DESC
     LIMIT 1`,
    [driverUserId]
  );
  let context = null;
  if (ride) {
    const target = String(ride.status).toLowerCase() === 'in_progress'
      ? normalizeCoordinate({ latitude: ride.dropoff_lat, longitude: ride.dropoff_lng })
      : normalizeCoordinate({ latitude: ride.pickup_lat, longitude: ride.pickup_lng });
    context = {
      type: 'ride',
      id: Number(ride.id),
      passengerUserId: ride.passenger_user_id,
      status: ride.status,
      target,
      savedRouteCoordinates: String(ride.status).toLowerCase() === 'in_progress'
        ? decodePolyline(String(ride.route_polyline || ''))
        : [],
      trackingActive: true,
    };
  } else {
    const [hire] = await query(
      `SELECT hb.id, hb.hire_request_id, hb.passenger_user_id, hb.driver_user_id, hb.status,
              hr.pickup_lat, hr.pickup_lng, hr.dropoff_lat, hr.dropoff_lng
       FROM hire_bookings hb
       INNER JOIN hire_requests hr ON hr.id = hb.hire_request_id
       WHERE hb.driver_user_id = ?
         AND hb.status IN ('confirmed', 'driver_arrived', 'in_progress')
       ORDER BY COALESCE(hb.started_at, hb.arrived_at, hb.created_at) DESC, hb.id DESC
       LIMIT 1`,
      [driverUserId]
    );
    if (hire) {
      context = {
        type: 'hire',
        id: Number(hire.id),
        hireRequestId: Number(hire.hire_request_id),
        passengerUserId: hire.passenger_user_id,
        driverUserId: hire.driver_user_id,
        status: hire.status,
        target: String(hire.status).toLowerCase() === 'in_progress'
          ? normalizeCoordinate({ latitude: hire.dropoff_lat, longitude: hire.dropoff_lng })
          : normalizeCoordinate({ latitude: hire.pickup_lat, longitude: hire.pickup_lng }),
        savedRouteCoordinates: [],
        trackingActive: true,
      };
    }
  }
  if (!context) {
    context = { type: null, trackingActive: Number(availability?.is_online || 0) === 1 };
  }
  activeContextCache.set(driverUserId, { loadedAt: Date.now(), context });
  return context;
}

function scheduleRouteRefresh(driverUserId, context, origin) {
  if (!context?.target || !context?.type) return;
  const cacheKey = routeContextKey(context);
  const current = routeContextCache.get(driverUserId);
  const targetChanged = current?.cacheKey !== cacheKey;
  if (!targetChanged && current && Date.now() - current.refreshedAt < ROUTE_REFRESH_MS) return;
  if (routeRefreshInFlight.has(driverUserId)) return;

  const request = fetchCachedDirections({
    origin,
    destination: context.target,
    includeTraffic: true,
    cacheTtlSeconds: 0,
  }).then((route) => {
    const authoritative = route?.fallback !== true;
    const coordinates = authoritative && Array.isArray(route?.coordinates)
      ? route.coordinates.map(normalizeCoordinate).filter(Boolean)
      : [];
    routeContextCache.set(driverUserId, {
      cacheKey,
      refreshedAt: Date.now(),
      coordinates,
      distanceMeters: authoritative ? Number(route?.distanceMeters || 0) : 0,
      durationSeconds: authoritative ? Number(route?.durationSeconds || 0) : 0,
    });
  }).catch((error) => {
    console.warn('[driver.tracking] route refresh failed', {
      driverUserId,
      rideRequestId: context.type === 'ride' ? context.id : null,
      message: error?.message || String(error),
    });
  }).finally(() => routeRefreshInFlight.delete(driverUserId));
  routeRefreshInFlight.set(driverUserId, request);
}

async function hydrateLatest(driverUserId) {
  if (latestLocationCache.has(driverUserId)) return latestLocationCache.get(driverUserId);
  const [row] = await query(
    `SELECT latitude, longitude, accuracy_meters, device_recorded_at, server_received_at, sequence_number
     FROM driver_latest_locations WHERE driver_user_id = ? LIMIT 1`,
    [driverUserId]
  );
  if (!row) return null;
  const latest = {
    coordinate: normalizeCoordinate(row),
    accuracy: nullableNumber(row.accuracy_meters),
    deviceRecordedAt: normalizeTimestamp(row.device_recorded_at),
    serverReceivedAt: normalizeTimestamp(row.server_received_at),
    sequence: nullableNumber(row.sequence_number),
  };
  latestLocationCache.set(driverUserId, latest);
  return latest;
}

function validateFix(payload, previous, now) {
  const coordinate = normalizeCoordinate(payload);
  if (!coordinate) return { accepted: false, status: 400, reason: 'invalid_coordinate' };
  const accuracy = nullableNumber(payload?.accuracy);
  if (accuracy !== null && (accuracy < 0 || accuracy > MAX_ACCURACY_METERS)) {
    return { accepted: false, status: 202, reason: 'poor_accuracy' };
  }
  const speed = nullableNumber(payload?.speed);
  if (speed !== null && (speed < 0 || speed > MAX_SPEED_MPS)) {
    return { accepted: false, status: 202, reason: 'impossible_reported_speed' };
  }
  const deviceRecordedAt = normalizeTimestamp(payload?.recordedAt ?? payload?.timestamp);
  if (deviceRecordedAt && now.getTime() - deviceRecordedAt.getTime() > MAX_DEVICE_AGE_MS) {
    return { accepted: false, status: 202, reason: 'stale_fix' };
  }
  if (deviceRecordedAt && deviceRecordedAt.getTime() - now.getTime() > MAX_FUTURE_SKEW_MS) {
    return { accepted: false, status: 202, reason: 'future_fix' };
  }
  const sequence = nullableNumber(payload?.sequence);
  if (previous?.sequence !== null && previous?.sequence !== undefined && sequence !== null && sequence <= previous.sequence) {
    return { accepted: false, status: 202, reason: 'out_of_order_sequence' };
  }
  const previousTime = previous?.deviceRecordedAt || previous?.serverReceivedAt || null;
  const nextTime = deviceRecordedAt || now;
  if (previousTime && nextTime.getTime() <= previousTime.getTime()) {
    return { accepted: false, status: 202, reason: 'out_of_order_timestamp' };
  }
  if (previous?.coordinate && previousTime) {
    const elapsedSeconds = Math.max(0.001, (nextTime.getTime() - previousTime.getTime()) / 1000);
    const displacement = distanceMeters(previous.coordinate, coordinate);
    const accuracyAllowance = Math.max(accuracy || 0, previous.accuracy || 0) * 2;
    if (displacement > accuracyAllowance && displacement / elapsedSeconds > MAX_IMPLIED_SPEED_MPS) {
      return { accepted: false, status: 202, reason: 'impossible_jump' };
    }
  }
  return {
    accepted: true,
    coordinate,
    accuracy,
    speed,
    heading: normalizeHeading(payload?.heading),
    deviceRecordedAt,
    sequence,
  };
}

function routeMetrics(driverUserId, context) {
  const cached = routeContextCache.get(driverUserId);
  if (!cached || cached.cacheKey !== routeContextKey(context)) return {};
  return {
    driverDistanceKm: cached.distanceMeters > 0 ? Number((cached.distanceMeters / 1000).toFixed(2)) : null,
    driverEtaMinutes: cached.durationSeconds > 0 ? Math.max(1, Math.round(cached.durationSeconds / 60)) : null,
    routeCoordinates: cached.coordinates,
  };
}

async function persistTrackingEvent(record) {
  await query(
    `INSERT INTO driver_location_events (
       event_id, driver_user_id, passenger_user_id, ride_request_id, hire_booking_id,
       latitude, longitude, raw_latitude, raw_longitude, accuracy_meters, speed_mps,
       heading_degrees, device_recorded_at, server_received_at, emitted_at, source, is_map_matched
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      record.eventId,
      record.driverUserId,
      record.passengerUserId || null,
      record.rideRequestId || null,
      record.hireBookingId || null,
      record.coordinate.latitude,
      record.coordinate.longitude,
      record.rawCoordinate.latitude,
      record.rawCoordinate.longitude,
      record.accuracy,
      record.speed,
      record.heading,
      record.deviceRecordedAt,
      record.serverReceivedAt,
      record.emittedAt,
      record.source,
      record.mapMatched ? 1 : 0,
    ]
  );
}

export async function processDriverLocation({ driverUserId, payload = {}, source = 'foreground' }) {
  const normalizedDriverUserId = String(driverUserId || '').trim();
  const serverReceivedAt = new Date();
  const context = await loadActiveContext(normalizedDriverUserId);
  if (!context?.trackingActive) {
    return { accepted: false, trackingActive: false, reason: 'tracking_inactive' };
  }
  const requestedRideId = nullableNumber(payload?.rideRequestId);
  if (requestedRideId !== null && (context.type !== 'ride' || requestedRideId !== Number(context.id))) {
    return { accepted: false, trackingActive: true, status: 409, reason: 'ride_assignment_mismatch' };
  }

  const previous = await hydrateLatest(normalizedDriverUserId);
  const validated = validateFix(payload, previous, serverReceivedAt);
  if (!validated.accepted) {
    console.warn('[driver.tracking] fix rejected', {
      driverUserId: normalizedDriverUserId,
      rideRequestId: context.type === 'ride' ? context.id : null,
      source,
      reason: validated.reason,
    });
    return { ...validated, trackingActive: true };
  }

  scheduleRouteRefresh(normalizedDriverUserId, context, validated.coordinate);
  const metrics = routeMetrics(normalizedDriverUserId, context);
  const matchRoute = metrics.routeCoordinates?.length > 1
    ? metrics.routeCoordinates
    : context.savedRouteCoordinates;
  const snapped = snapToRoute(validated.coordinate, matchRoute);
  const coordinate = snapped?.coordinate || validated.coordinate;
  const mapMatched = Boolean(snapped);
  const eventId = crypto.randomUUID();
  const emittedAt = new Date();
  const rideRequestId = context.type === 'ride' ? context.id : null;
  const hireBookingId = context.type === 'hire' ? context.id : null;

  await query(
    `INSERT INTO driver_latest_locations (
       driver_user_id, ride_request_id, hire_booking_id, latitude, longitude,
       raw_latitude, raw_longitude, accuracy_meters, speed_mps, heading_degrees,
       device_recorded_at, server_received_at, source, is_map_matched, sequence_number
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       ride_request_id = VALUES(ride_request_id), hire_booking_id = VALUES(hire_booking_id),
       latitude = VALUES(latitude), longitude = VALUES(longitude),
       raw_latitude = VALUES(raw_latitude), raw_longitude = VALUES(raw_longitude),
       accuracy_meters = VALUES(accuracy_meters), speed_mps = VALUES(speed_mps),
       heading_degrees = VALUES(heading_degrees), device_recorded_at = VALUES(device_recorded_at),
       server_received_at = VALUES(server_received_at), source = VALUES(source),
       is_map_matched = VALUES(is_map_matched), sequence_number = VALUES(sequence_number)`,
    [
      normalizedDriverUserId, rideRequestId, hireBookingId, coordinate.latitude, coordinate.longitude,
      validated.coordinate.latitude, validated.coordinate.longitude, validated.accuracy, validated.speed,
      validated.heading, validated.deviceRecordedAt, serverReceivedAt, source, mapMatched ? 1 : 0, validated.sequence,
    ]
  );
  await query(
    `UPDATE driver_availability
     SET current_lat = ?, current_lng = ?, location_updated_at = ?, last_seen_at = ?
     WHERE driver_user_id = ?`,
    [coordinate.latitude, coordinate.longitude, serverReceivedAt, serverReceivedAt, normalizedDriverUserId]
  );

  latestLocationCache.set(normalizedDriverUserId, {
    coordinate,
    accuracy: validated.accuracy,
    deviceRecordedAt: validated.deviceRecordedAt,
    serverReceivedAt,
    sequence: validated.sequence,
  });

  const livePayload = {
    locationEventId: eventId,
    driverUserId: normalizedDriverUserId,
    driverCoordinate: coordinate,
    driverHeading: validated.heading,
    driverSpeedMps: validated.speed,
    driverLocationAccuracyMeters: validated.accuracy,
    driverLocationUpdatedAt: serverReceivedAt.toISOString(),
    driverLocationRecordedAt: validated.deviceRecordedAt?.toISOString() || null,
    driverLocationMapMatched: mapMatched,
    driverEtaMinutes: metrics.driverEtaMinutes ?? null,
    driverDistanceKm: metrics.driverDistanceKm ?? null,
  };
  await persistTrackingEvent({
    eventId,
    driverUserId: normalizedDriverUserId,
    passengerUserId: context.passengerUserId,
    rideRequestId,
    hireBookingId,
    coordinate,
    rawCoordinate: validated.coordinate,
    accuracy: validated.accuracy,
    speed: validated.speed,
    heading: validated.heading,
    deviceRecordedAt: validated.deviceRecordedAt,
    serverReceivedAt,
    emittedAt,
    source,
    mapMatched,
  }).catch((error) => {
    console.error('[driver.tracking] telemetry insert failed', error?.message || error);
  });

  if (context.type === 'ride' && context.passengerUserId) {
    emitRideStatusToPassenger(context.passengerUserId, {
      rideRequestId: context.id,
      status: context.status,
      ...livePayload,
    });
  } else if (context.type === 'hire' && context.passengerUserId) {
    const hirePayload = {
      hireBookingId: context.id,
      hireRequestId: context.hireRequestId,
      status: context.status,
      driverStage: mapHireDriverStage(context.status),
      passengerStage: mapHirePassengerStage(context.status),
      ...livePayload,
    };
    emitHireBookingUpdated(context.passengerUserId, hirePayload);
    emitHireBookingUpdated(context.driverUserId, hirePayload);
  }

  console.log('[driver.tracking] location accepted', {
    eventId,
    driverUserId: normalizedDriverUserId,
    rideRequestId,
    hireBookingId,
    source,
    mapMatched,
    accuracy: validated.accuracy,
    generatedToServerMs: validated.deviceRecordedAt
      ? serverReceivedAt.getTime() - validated.deviceRecordedAt.getTime()
      : null,
    serverToEmitMs: emittedAt.getTime() - serverReceivedAt.getTime(),
  });

  return {
    accepted: true,
    trackingActive: true,
    eventId,
    locationUpdatedAt: serverReceivedAt.toISOString(),
    coordinate,
    mapMatched,
    driverEtaMinutes: metrics.driverEtaMinutes ?? null,
    driverDistanceKm: metrics.driverDistanceKm ?? null,
  };
}

export async function acknowledgeDriverLocation({ passengerUserId, eventId, clientReceivedAt }) {
  const normalizedEventId = String(eventId || '').trim();
  if (!normalizedEventId || !passengerUserId) return false;
  const receivedAt = normalizeTimestamp(clientReceivedAt) || new Date();
  const result = await query(
    `UPDATE driver_location_events
     SET passenger_received_at = COALESCE(passenger_received_at, ?),
         acknowledged_at = CURRENT_TIMESTAMP(3)
     WHERE event_id = ? AND passenger_user_id = ?`,
    [receivedAt, normalizedEventId, passengerUserId]
  );
  const acknowledged = Number(result?.affectedRows || 0) > 0;
  console.log('[driver.tracking] passenger acknowledgement', {
    eventId: normalizedEventId,
    passengerUserId,
    acknowledged,
  });
  return acknowledged;
}
