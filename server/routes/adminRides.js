import { Router } from 'express';
import { query } from '../db/connection.js';
import { requireAdminAuth } from '../middleware/adminAuth.js';
import { requirePermission } from '../middleware/requirePermission.js';
import { buildRideStopsPayload } from '../lib/ride-stops.js';
import { formatCancelledByLabel, inferCancelledBy } from '../lib/ride-cancellation.js';
import { buildAdminSafetyPinPayload } from '../lib/ride-safety-pin.js';
import { getUserById } from '../lib/users.js';
import { sendExpoPushNotifications } from '../lib/push.js';
import {
  emitRideRequestRemovedFromDriver,
  emitRideStatusToDriver,
  emitRideStatusToPassenger,
} from '../lib/realtime.js';
import {
  createOrRefreshAdminShareLink,
  getActiveAdminShareLink,
  resolveRideForAdminShare,
  revokeAdminShareLinks,
  serializeAdminShareLink,
} from '../lib/admin-ride-share.js';
import { expireAbandonedOpenRideRequests } from '../lib/ride-offer-expiry.js';
import {
  createDispatchRide,
  listDispatchRideOptions,
  loadDispatchPlaceDetails,
  lookupDispatchPassenger,
  quoteDispatchRide,
  searchDispatchPlaces,
} from '../lib/admin-ride-dispatch.js';
import {
  assignAcceptedDriverToRide,
  isAdminDispatchedRide,
} from '../lib/assign-ride-driver.js';
import {
  getDriverCancellationReserveByRide,
  reviewDriverCancellationReserve,
} from '../lib/driver-cancellation-reserve.js';

const router = Router();
const LIVE_MAP_PLACE_RADIUS_KM = 8;
const DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM = 8;
const ADMIN_CANCELLABLE_STATUSES = ['requested', 'driver_found', 'driver_assigned', 'driver_arrived', 'in_progress'];
const DEMAND_HEATMAP_WINDOWS = new Map([
  ['1h', 1],
  ['6h', 6],
  ['24h', 24],
  ['7d', 24 * 7],
  ['30d', 24 * 30],
]);

function normalizeDemandHeatmapWindow(value) {
  const normalized = String(value || '24h').trim().toLowerCase();
  return DEMAND_HEATMAP_WINDOWS.has(normalized) ? normalized : '24h';
}

function normalizeDemandHeatmapMarket(value) {
  const normalized = String(value || 'all').trim().toUpperCase();
  return normalized === 'ZA' || normalized === 'ZW' ? normalized : 'all';
}

async function notifyUserPush(userId, { title, body, data = {} }) {
  // Admin book-for-passenger rides use synthetic dispatch:* passenger IDs — not Clerk users.
  if (!userId || String(userId).startsWith('dispatch:')) return;
  try {
    const user = await getUserById(userId);
    const pushToken = user?.privateMetadata?.pushToken;
    if (!pushToken) return;
    await sendExpoPushNotifications({
      to: pushToken,
      title,
      body,
      data,
    });
  } catch (error) {
    console.warn('[admin.rides] push notify failed', {
      userId,
      message: error?.message || String(error),
    });
  }
}

function resolveCancelledBy(row) {
  return inferCancelledBy({
    cancelledBy: row?.cancelled_by,
    status: row?.status,
    cancellationReason: row?.cancellation_reason,
  });
}

function decodePolyline(encoded, precision = 5) {
  if (!encoded) return [];
  let index = 0;
  let latitude = 0;
  let longitude = 0;
  const coordinates = [];
  const factor = Math.pow(10, precision);

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = null;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    const deltaLat = (result & 1) ? ~(result >> 1) : (result >> 1);
    latitude += deltaLat;

    shift = 0;
    result = 0;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    const deltaLng = (result & 1) ? ~(result >> 1) : (result >> 1);
    longitude += deltaLng;

    coordinates.push({
      lat: latitude / factor,
      lng: longitude / factor,
    });
  }

  return coordinates;
}

function mapRideStatus(status) {
  if (status === 'driver_assigned' || status === 'driver_arrived' || status === 'in_progress') return 'In Progress';
  if (status === 'completed') return 'Completed';
  if (status === 'driver_found' || status === 'requested') return 'Requested';
  return 'Cancelled';
}

function toRadians(value) {
  return (Number(value) * Math.PI) / 180;
}

function calculateDistanceKm(start, end) {
  if (!start || !end) return Infinity;
  const earthRadiusKm = 6371;
  const dLat = toRadians(end.lat - start.lat);
  const dLng = toRadians(end.lng - start.lng);
  const lat1 = toRadians(start.lat);
  const lat2 = toRadians(end.lat);
  const a = (
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2)
  );
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

function buildRideFilters(req) {
  const search = String(req.query.search || '').trim().toLowerCase();
  const status = String(req.query.status || 'all').trim().toLowerCase();
  const dateFrom = String(req.query.dateFrom || '').trim();
  const dateTo = String(req.query.dateTo || '').trim();
  const countryCode = String(req.query.countryCode || 'all').trim().toUpperCase();
  const clauses = [];
  const params = [];
  const activityTimestampSql = `COALESCE(completed_at, cancelled_at, started_at, arrived_at, assigned_at, driver_found_at, requested_at)`;

  if (search) {
    clauses.push(`(
      LOWER(COALESCE(public_id, '')) LIKE ?
      OR LOWER(COALESCE(passenger_name, '')) LIKE ?
      OR LOWER(COALESCE(driver_name, '')) LIKE ?
      OR LOWER(COALESCE(pickup_label, '')) LIKE ?
      OR LOWER(COALESCE(dropoff_label, '')) LIKE ?
    )`);
    const searchParam = `%${search}%`;
    params.push(searchParam, searchParam, searchParam, searchParam, searchParam);
  }

  if (status === 'requested') {
    clauses.push(`status IN ('requested', 'driver_found')`);
  } else if (status === 'in_progress') {
    clauses.push(`status IN ('driver_assigned', 'driver_arrived', 'in_progress')`);
  } else if (status === 'completed') {
    clauses.push(`status = 'completed'`);
  } else if (status === 'cancelled') {
    clauses.push(`status IN ('cancelled', 'expired')`);
  }

  if (dateFrom) {
    clauses.push(`DATE(${activityTimestampSql}) >= ?`);
    params.push(dateFrom);
  }

  if (dateTo) {
    clauses.push(`DATE(${activityTimestampSql}) <= ?`);
    params.push(dateTo);
  }

  if (countryCode === 'ZA' || countryCode === 'ZW') {
    clauses.push('country_code = ?');
    params.push(countryCode);
  }

  return {
    whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function normalizePanicAlertStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizePanicFollowUpStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizePanicCasePriority(value) {
  return String(value || '').trim().toLowerCase();
}

router.get('/dispatch/options', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    return res.json(await listDispatchRideOptions(req.query?.countryCode));
  } catch (err) {
    console.error('GET /api/admin/rides/dispatch/options', err);
    return res.status(500).json({ error: err?.message || 'Could not load booking options' });
  }
});

router.get('/dispatch/places', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const suggestions = await searchDispatchPlaces(req.query?.query, {
      latitude: req.query?.latitude,
      longitude: req.query?.longitude,
    });
    return res.json({ suggestions });
  } catch (err) {
    console.error('GET /api/admin/rides/dispatch/places', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Could not search places' });
  }
});

router.post('/dispatch/place-details', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const place = await loadDispatchPlaceDetails(req.body?.placeId);
    if (!place) {
      return res.status(404).json({ error: 'Place not found' });
    }
    return res.json({ place });
  } catch (err) {
    console.error('POST /api/admin/rides/dispatch/place-details', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Could not load that place' });
  }
});

router.get('/dispatch/passenger', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    return res.json(await lookupDispatchPassenger(req.query?.phone, req.query?.countryCode));
  } catch (err) {
    console.error('GET /api/admin/rides/dispatch/passenger', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Could not look up passenger' });
  }
});

router.post('/dispatch/quote', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const quote = await quoteDispatchRide({
      pickupCoordinate: req.body?.pickupCoordinate,
      dropoffCoordinate: req.body?.dropoffCoordinate,
      pickupLabel: req.body?.pickupLabel,
      dropoffLabel: req.body?.dropoffLabel,
      intermediateStops: req.body?.intermediateStops,
      selectedTierKey: req.body?.selectedTierKey || req.body?.tierKey,
      passengerCount: req.body?.passengerCount,
      paymentMethod: req.body?.paymentMethod,
      countryCode: req.body?.countryCode,
    });
    return res.json({ quote });
  } catch (err) {
    console.error('POST /api/admin/rides/dispatch/quote', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Could not estimate this ride' });
  }
});

router.post('/dispatch', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const data = await createDispatchRide({
      quotedAmount: req.body?.quotedAmount,
      passengerName: req.body?.passengerName,
      passengerPhone: req.body?.passengerPhone,
      pickupCoordinate: req.body?.pickupCoordinate,
      dropoffCoordinate: req.body?.dropoffCoordinate,
      pickupLabel: req.body?.pickupLabel,
      dropoffLabel: req.body?.dropoffLabel,
      intermediateStops: req.body?.intermediateStops,
      selectedTierKey: req.body?.selectedTierKey || req.body?.tierKey,
      passengerCount: req.body?.passengerCount,
      paymentMethod: req.body?.paymentMethod,
      adminUserId: req.admin?.id,
      countryCode: req.body?.countryCode,
    });
    return res.status(201).json(data);
  } catch (err) {
    console.error('POST /api/admin/rides/dispatch', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Could not request this ride' });
  }
});

router.get('/', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    await expireAbandonedOpenRideRequests().catch((cleanupError) => {
      console.warn('[admin.rides] abandoned open-request cleanup failed', {
        message: cleanupError?.message || String(cleanupError),
      });
    });

    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 10, 1), 100);
    const offset = (page - 1) * pageSize;
    const { whereSql, params } = buildRideFilters(req);

    const [rows, summaryRows, countRows, panicAlertRows, lostItemRows] = await Promise.all([
      query(
        `SELECT
          rr.id,
          rr.public_id,
          rr.passenger_name,
          rr.driver_name,
          rr.pickup_label,
          rr.dropoff_label,
          rr.estimated_amount,
          rr.original_estimated_amount,
          rr.discount_amount,
          rr.final_estimated_amount,
          rr.driver_reimbursement_amount,
          rr.discount_code,
          rr.tip_amount,
          rr.country_code,
          rr.currency_code,
          rr.payment_status,
          rr.payment_provider,
          rr.payment_method,
          rr.status,
          rr.requested_tier_name,
          rr.requested_at,
          rr.completed_at,
          rr.cancelled_at,
          rr.cancellation_reason,
          rr.cancelled_by,
          COALESCE(li.open_lost_items, 0) AS open_lost_items,
          COALESCE(pa.open_panic_alerts, 0) AS open_panic_alerts
        FROM ride_requests rr
        LEFT JOIN (
          SELECT ride_request_id, COUNT(*) AS open_lost_items
          FROM ride_lost_items
          WHERE status IN ('open', 'contacted')
          GROUP BY ride_request_id
        ) li ON li.ride_request_id = rr.id
        LEFT JOIN (
          SELECT ride_request_id, COUNT(*) AS open_panic_alerts
          FROM ride_panic_alerts
          WHERE status = 'open'
          GROUP BY ride_request_id
        ) pa ON pa.ride_request_id = rr.id
        ${whereSql}
        ORDER BY COALESCE(rr.completed_at, rr.cancelled_at, rr.started_at, rr.arrived_at, rr.assigned_at, rr.driver_found_at, rr.requested_at) DESC, rr.id DESC
        LIMIT ${pageSize} OFFSET ${offset}`,
        params
      ),
      query(
        `SELECT status, COUNT(*) AS total
         FROM ride_requests
         ${whereSql}
         GROUP BY status`,
        params
      ),
      query(
        `SELECT COUNT(*) AS total
         FROM ride_requests
         ${whereSql}`,
        params
      ),
      query(
        `SELECT COUNT(*) AS total
         FROM ride_panic_alerts
         WHERE status = 'open'`
      ),
      query(
        `SELECT COUNT(*) AS total
         FROM ride_lost_items
         WHERE status IN ('open', 'contacted')`
      ),
    ]);

    const summary = {
      activeTrips: 0,
      completed: 0,
      cancelled: 0,
      requested: 0,
      panicAlerts: Number(panicAlertRows?.[0]?.total || 0),
      lostItems: Number(lostItemRows?.[0]?.total || 0),
    };

    for (const row of summaryRows) {
      const status = String(row.status || '');
      const total = Number(row.total || 0);
      if (['driver_assigned', 'driver_arrived', 'in_progress'].includes(status)) summary.activeTrips += total;
      else if (status === 'completed') summary.completed += total;
      else if (status === 'cancelled' || status === 'expired') summary.cancelled += total;
      else if (status === 'requested' || status === 'driver_found') summary.requested += total;
    }

    const total = Number(countRows?.[0]?.total || 0);
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);

    return res.json({
      summary,
      rides: rows.map((row) => ({
        rowId: row.id,
        id: row.public_id,
        rider: row.passenger_name || 'Passenger',
        driver: row.driver_name || 'No driver assigned',
        route: `${row.pickup_label} -> ${row.dropoff_label}`,
        fare: `${row.currency_code || (row.country_code === 'ZA' ? 'ZAR' : 'USD')} ${Number(row.final_estimated_amount || row.estimated_amount || 0).toFixed(2)}`,
        countryCode: row.country_code || 'ZW',
        currencyCode: row.currency_code || (row.country_code === 'ZA' ? 'ZAR' : 'USD'),
        fareAmount: Number(row.final_estimated_amount || row.estimated_amount || 0),
        originalEstimatedAmount: Number(row.original_estimated_amount || row.estimated_amount || 0),
        discountAmount: Number(row.discount_amount || 0),
        driverReimbursementAmount: Number(row.driver_reimbursement_amount || 0),
        discountCode: row.discount_code || null,
        tipAmount: Number(row.tip_amount || 0),
        totalAmount: Number(row.final_estimated_amount || row.estimated_amount || 0) + Number(row.tip_amount || 0),
        payment: row.payment_status === 'paid'
          ? (row.payment_method || row.payment_provider || 'Paid')
          : 'Unpaid',
        paymentStatus: row.payment_status || 'unpaid',
        paymentProvider: row.payment_provider || null,
        paymentMethod: row.payment_method || null,
        status: mapRideStatus(row.status),
        rawStatus: row.status,
        tierName: row.requested_tier_name,
        openLostItems: Number(row.open_lost_items || 0),
        openPanicAlerts: Number(row.open_panic_alerts || 0),
        requestedAt: row.requested_at,
        completedAt: row.completed_at,
        cancelledAt: row.cancelled_at,
        cancellationReason: row.cancellation_reason || null,
        cancelledBy: resolveCancelledBy(row),
        cancelledByLabel: formatCancelledByLabel(resolveCancelledBy(row)),
      })),
      total,
      page,
      pageSize,
      totalPages,
    });
  } catch (err) {
    console.error('GET /api/admin/rides', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/demand-heatmap', requireAdminAuth, requirePermission('live_map.read'), async (req, res) => {
  try {
    const windowKey = normalizeDemandHeatmapWindow(req.query.window);
    const windowHours = DEMAND_HEATMAP_WINDOWS.get(windowKey);
    const market = normalizeDemandHeatmapMarket(req.query.market);
    const cutoff = new Date(Date.now() - windowHours * 60 * 60 * 1000);
    const clauses = [
      'requested_at >= ?',
      'pickup_lat IS NOT NULL',
      'pickup_lng IS NOT NULL',
    ];
    const params = [cutoff];

    if (market !== 'all') {
      clauses.push("COALESCE(country_code, 'ZW') = ?");
      params.push(market);
    }

    const rows = await query(
      `SELECT
         COALESCE(country_code, 'ZW') AS country_code,
         ROUND(pickup_lat, 3) AS latitude,
         ROUND(pickup_lng, 3) AS longitude,
         COUNT(*) AS request_count,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
         SUM(CASE WHEN status IN ('cancelled', 'expired', 'no_driver_found') THEN 1 ELSE 0 END) AS unfulfilled_count,
         SUM(CASE WHEN status IN ('requested', 'driver_found') THEN 1 ELSE 0 END) AS waiting_count,
         MAX(pickup_label) AS sample_label,
         MAX(requested_at) AS last_request_at
       FROM ride_requests
       WHERE ${clauses.join(' AND ')}
       GROUP BY COALESCE(country_code, 'ZW'), ROUND(pickup_lat, 3), ROUND(pickup_lng, 3)
       ORDER BY request_count DESC, last_request_at DESC
       LIMIT 750`,
      params
    );

    const maxRequests = Math.max(...rows.map((row) => Number(row.request_count || 0)), 1);
    const points = rows.map((row, index) => {
      const requests = Number(row.request_count || 0);
      const completed = Number(row.completed_count || 0);
      const unfulfilled = Number(row.unfulfilled_count || 0);
      const waiting = Number(row.waiting_count || 0);
      const intensity = requests / maxRequests;
      return {
        id: `demand-${row.country_code}-${index}`,
        countryCode: row.country_code || 'ZW',
        lat: Number(row.latitude),
        lng: Number(row.longitude),
        requests,
        completed,
        unfulfilled,
        waiting,
        intensity: Number(intensity.toFixed(4)),
        level: intensity >= 0.67 ? 'very_high' : intensity >= 0.34 ? 'high' : intensity >= 0.15 ? 'moderate' : 'low',
        label: row.sample_label || 'Pickup area',
        lastRequestAt: row.last_request_at || null,
      };
    });

    const totalRequests = points.reduce((sum, point) => sum + point.requests, 0);
    const totalCompleted = points.reduce((sum, point) => sum + point.completed, 0);
    const totalUnfulfilled = points.reduce((sum, point) => sum + point.unfulfilled, 0);
    const allPoints = points.filter((point) => Number.isFinite(point.lat) && Number.isFinite(point.lng));
    const bounds = allPoints.length
      ? {
          minLat: Math.min(...allPoints.map((point) => point.lat)),
          maxLat: Math.max(...allPoints.map((point) => point.lat)),
          minLng: Math.min(...allPoints.map((point) => point.lng)),
          maxLng: Math.max(...allPoints.map((point) => point.lng)),
        }
      : null;

    return res.json({
      window: windowKey,
      windowHours,
      market,
      generatedAt: new Date().toISOString(),
      bounds,
      summary: {
        totalRequests,
        totalCompleted,
        totalUnfulfilled,
        hotspotCount: points.filter((point) => point.level === 'very_high' || point.level === 'high').length,
        mappedAreas: points.length,
      },
      points,
      topAreas: points.slice(0, 12),
    });
  } catch (err) {
    console.error('GET /api/admin/rides/demand-heatmap', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/live-map', requireAdminAuth, requirePermission('live_map.read'), async (req, res) => {
  try {
    const placeSearch = String(req.query.placeSearch || '').trim().toLowerCase();
    const driverRows = await query(
      `SELECT
         da.driver_user_id,
         da.driver_name,
         da.is_online,
         da.current_lat,
         da.current_lng,
         da.last_seen_at,
         rr.id AS ride_request_id,
         rr.public_id,
         rr.passenger_name,
         rr.pickup_label,
         rr.dropoff_label,
         rr.pickup_lat,
         rr.pickup_lng,
         rr.dropoff_lat,
         rr.dropoff_lng,
         rr.status AS ride_status
       FROM driver_availability da
       LEFT JOIN ride_requests rr
         ON rr.driver_user_id = da.driver_user_id
        AND rr.status IN ('driver_assigned', 'driver_arrived', 'in_progress')
       WHERE da.current_lat IS NOT NULL
         AND da.current_lng IS NOT NULL
       ORDER BY da.updated_at DESC`
    );

    const tripRows = await query(
      `SELECT
         ride_requests.id,
         ride_requests.public_id,
         ride_requests.passenger_user_id,
         ride_requests.passenger_name,
         ride_requests.driver_user_id,
         ride_requests.driver_name,
         ride_requests.requested_tier_name,
         ride_requests.pickup_label,
         ride_requests.dropoff_label,
         ride_requests.intermediate_stops_json,
         ride_requests.current_stop_index,
         ride_requests.pickup_lat,
         ride_requests.pickup_lng,
         ride_requests.dropoff_lat,
         ride_requests.dropoff_lng,
         ride_requests.route_polyline,
         da.current_lat AS driver_current_lat,
         da.current_lng AS driver_current_lng,
         ride_requests.status
       FROM ride_requests
       LEFT JOIN driver_availability da ON da.driver_user_id = ride_requests.driver_user_id
       WHERE ride_requests.status IN ('driver_assigned', 'driver_arrived', 'in_progress')
       ORDER BY COALESCE(ride_requests.arrived_at, ride_requests.assigned_at, ride_requests.requested_at) DESC`
    );

    let searchContext = null;
    if (placeSearch) {
      const placeRows = await query(
        `SELECT
           pickup_label,
           dropoff_label,
           pickup_lat,
           pickup_lng,
           dropoff_lat,
           dropoff_lng
         FROM ride_requests
         WHERE (
           LOWER(COALESCE(pickup_label, '')) LIKE ?
           OR LOWER(COALESCE(dropoff_label, '')) LIKE ?
         )
           AND (
             (pickup_lat IS NOT NULL AND pickup_lng IS NOT NULL)
             OR (dropoff_lat IS NOT NULL AND dropoff_lng IS NOT NULL)
           )
         ORDER BY requested_at DESC
         LIMIT 20`,
        [`%${placeSearch}%`, `%${placeSearch}%`]
      );

      const anchorPoints = [];
      placeRows.forEach((row) => {
        if (row.pickup_lat !== null && row.pickup_lng !== null) {
          anchorPoints.push({ lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) });
        }
        if (row.dropoff_lat !== null && row.dropoff_lng !== null) {
          anchorPoints.push({ lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) });
        }
      });

      if (anchorPoints.length > 0) {
        const anchor = {
          lat: anchorPoints.reduce((sum, point) => sum + point.lat, 0) / anchorPoints.length,
          lng: anchorPoints.reduce((sum, point) => sum + point.lng, 0) / anchorPoints.length,
        };

        searchContext = {
          query: placeSearch,
          anchor,
          matchedPlaces: placeRows.length,
          radiusKm: LIVE_MAP_PLACE_RADIUS_KM,
        };

        const driverNearMatch = (row) => {
          const rowPoint = { lat: Number(row.current_lat), lng: Number(row.current_lng) };
          const routeText = [row.pickup_label, row.dropoff_label, row.passenger_name].filter(Boolean).join(' ').toLowerCase();
          return routeText.includes(placeSearch) || calculateDistanceKm(anchor, rowPoint) <= LIVE_MAP_PLACE_RADIUS_KM;
        };

        const tripNearMatch = (row) => {
          const routeText = [row.pickup_label, row.dropoff_label, row.passenger_name, row.driver_name].filter(Boolean).join(' ').toLowerCase();
          const pickupDistance = row.pickup_lat !== null && row.pickup_lng !== null
            ? calculateDistanceKm(anchor, { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) })
            : Infinity;
          const dropoffDistance = row.dropoff_lat !== null && row.dropoff_lng !== null
            ? calculateDistanceKm(anchor, { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) })
            : Infinity;
          return routeText.includes(placeSearch) || pickupDistance <= LIVE_MAP_PLACE_RADIUS_KM || dropoffDistance <= LIVE_MAP_PLACE_RADIUS_KM;
        };

        driverRows.splice(0, driverRows.length, ...driverRows.filter(driverNearMatch));
        tripRows.splice(0, tripRows.length, ...tripRows.filter(tripNearMatch));
      } else {
        searchContext = {
          query: placeSearch,
          anchor: null,
          matchedPlaces: 0,
          radiusKm: LIVE_MAP_PLACE_RADIUS_KM,
        };
        driverRows.splice(0, driverRows.length);
        tripRows.splice(0, tripRows.length);
      }
    }

    const allPoints = [];
    driverRows.forEach((row) => {
      if (row.current_lat !== null && row.current_lng !== null) {
        allPoints.push({ lat: Number(row.current_lat), lng: Number(row.current_lng) });
      }
      if (row.pickup_lat !== null && row.pickup_lng !== null) {
        allPoints.push({ lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) });
      }
      if (row.dropoff_lat !== null && row.dropoff_lng !== null) {
        allPoints.push({ lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) });
      }
    });
    tripRows.forEach((row) => {
      if (row.pickup_lat !== null && row.pickup_lng !== null) {
        allPoints.push({ lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) });
      }
      if (row.dropoff_lat !== null && row.dropoff_lng !== null) {
        allPoints.push({ lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) });
      }
    });

    const bounds = allPoints.length
      ? {
          minLat: Math.min(...allPoints.map((point) => point.lat)),
          maxLat: Math.max(...allPoints.map((point) => point.lat)),
          minLng: Math.min(...allPoints.map((point) => point.lng)),
          maxLng: Math.max(...allPoints.map((point) => point.lng)),
        }
      : null;

    const summary = {
      totalDrivers: driverRows.length,
      availableDrivers: driverRows.filter((row) => row.is_online && !row.ride_status).length,
      pickupDrivers: driverRows.filter((row) => ['driver_assigned', 'driver_arrived'].includes(String(row.ride_status || ''))).length,
      onTripDrivers: driverRows.filter((row) => row.ride_status === 'in_progress').length,
      activeTrips: tripRows.length,
    };

    return res.json({
      summary,
      bounds,
      searchContext,
      refreshedAt: new Date().toISOString(),
      drivers: driverRows.map((row) => ({
        id: row.driver_user_id,
        name: row.driver_name || 'Driver',
        status: row.ride_status === 'in_progress'
          ? 'On Trip'
          : ['driver_assigned', 'driver_arrived'].includes(String(row.ride_status || ''))
            ? 'Pickup'
            : row.is_online
              ? 'Available'
              : 'Offline',
        lat: Number(row.current_lat),
        lng: Number(row.current_lng),
        lastSeenAt: row.last_seen_at || null,
        rideRequestId: row.ride_request_id || null,
        publicId: row.public_id || null,
        passengerName: row.passenger_name || null,
        route: row.pickup_label && row.dropoff_label ? `${row.pickup_label} -> ${row.dropoff_label}` : null,
        pickupCoordinate: row.pickup_lat === null || row.pickup_lng === null
          ? null
          : { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
        dropoffCoordinate: row.dropoff_lat === null || row.dropoff_lng === null
          ? null
          : { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
      })),
      trips: tripRows.map((row) => ({
        ...buildRideStopsPayload(row),
        rowId: row.id,
        id: row.public_id,
        rider: row.passenger_name || 'Passenger',
        riderUserId: row.passenger_user_id || null,
        driver: row.driver_name || 'Driver',
        driverUserId: row.driver_user_id || null,
        tierName: row.requested_tier_name || null,
        stage: row.status === 'in_progress'
          ? 'In Progress'
          : row.status === 'driver_arrived'
            ? 'Waiting for Customer'
            : 'Driver Arriving',
        route: `${row.pickup_label} -> ${row.dropoff_label}`,
        driverCoordinate: row.driver_current_lat === null || row.driver_current_lng === null
          ? null
          : {
              lat: Number(row.driver_current_lat),
              lng: Number(row.driver_current_lng),
            },
        pickupCoordinate: {
          lat: Number(row.pickup_lat),
          lng: Number(row.pickup_lng),
        },
        dropoffCoordinate: {
          lat: Number(row.dropoff_lat),
          lng: Number(row.dropoff_lng),
        },
        currentTargetCoordinate: (() => {
          const stopsPayload = buildRideStopsPayload(row);
          const target = stopsPayload.currentTargetCoordinate;
          if (!target) return null;
          return {
            lat: Number(target.latitude),
            lng: Number(target.longitude),
          };
        })(),
        routeCoordinates: decodePolyline(String(row.route_polyline || '').trim()),
      })),
    });
  } catch (err) {
    console.error('GET /api/admin/rides/live-map', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/panic-alerts', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const status = normalizePanicAlertStatus(req.query.status || 'open');
    const search = String(req.query.search || '').trim().toLowerCase();
    const clauses = [];
    const params = [];

    if (status && status !== 'all') {
      clauses.push('pa.status = ?');
      params.push(status);
    }

    if (search) {
      const searchParam = `%${search}%`;
      clauses.push(`(
        LOWER(COALESCE(pa.actor_name, '')) LIKE ?
        OR LOWER(COALESCE(pa.message, '')) LIKE ?
        OR LOWER(COALESCE(pa.case_reference, '')) LIKE ?
        OR LOWER(COALESCE(rr.public_id, '')) LIKE ?
        OR LOWER(COALESCE(rr.passenger_name, '')) LIKE ?
        OR LOWER(COALESCE(rr.driver_name, '')) LIKE ?
        OR LOWER(COALESCE(rr.pickup_label, '')) LIKE ?
        OR LOWER(COALESCE(rr.dropoff_label, '')) LIKE ?
      )`);
      params.push(searchParam, searchParam, searchParam, searchParam, searchParam, searchParam, searchParam, searchParam);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const rows = await query(
      `SELECT
         pa.id,
         pa.ride_request_id,
         pa.ride_public_id,
         pa.actor_role,
         pa.actor_user_id,
         pa.actor_name,
         pa.ride_status,
         pa.alert_stage,
         pa.message,
         pa.case_reference,
         pa.case_priority,
         pa.latitude,
         pa.longitude,
         pa.status,
         pa.admin_note,
         pa.assigned_admin_id,
         pa.follow_up_status,
         pa.follow_up_note,
         pa.follow_up_due_at,
         pa.last_followed_up_at,
         pa.resolved_at,
         pa.created_at,
         pa.updated_at,
         rr.public_id AS trip_public_id,
         rr.passenger_name,
         rr.driver_name,
         rr.pickup_label,
         rr.dropoff_label
       FROM ride_panic_alerts pa
       LEFT JOIN ride_requests rr
         ON rr.id = pa.ride_request_id
       ${whereSql}
       ORDER BY
         CASE pa.status
           WHEN 'open' THEN 0
           WHEN 'reviewed' THEN 1
           ELSE 2
         END,
         CASE pa.case_priority
           WHEN 'critical' THEN 0
           WHEN 'high' THEN 1
           ELSE 2
         END,
         pa.created_at DESC,
         pa.id DESC`,
      params,
    );

    return res.json({
      panicAlerts: (rows || []).map((row) => ({
        id: row.id,
        rideRequestId: row.ride_request_id,
        ridePublicId: row.ride_public_id || row.trip_public_id || null,
        actorRole: row.actor_role,
        actorUserId: row.actor_user_id,
        actorName: row.actor_name || null,
        rideStatus: row.ride_status,
        alertStage: row.alert_stage || null,
        message: row.message || null,
        caseReference: row.case_reference || null,
        casePriority: row.case_priority || 'critical',
        latitude: row.latitude === null ? null : Number(row.latitude),
        longitude: row.longitude === null ? null : Number(row.longitude),
        status: row.status,
        adminNote: row.admin_note || null,
        assignedAdminId: row.assigned_admin_id === null ? null : Number(row.assigned_admin_id),
        followUpStatus: row.follow_up_status || 'pending',
        followUpNote: row.follow_up_note || null,
        followUpDueAt: row.follow_up_due_at || null,
        lastFollowedUpAt: row.last_followed_up_at || null,
        resolvedAt: row.resolved_at || null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
        rider: row.passenger_name || 'Passenger',
        driver: row.driver_name || 'No driver assigned',
        route: `${row.pickup_label || '-'} -> ${row.dropoff_label || '-'}`,
      })),
    });
  } catch (err) {
    console.error('GET /api/admin/rides/panic-alerts', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/lost-items', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const status = String(req.query?.status || 'open').trim().toLowerCase();
    const search = String(req.query?.search || '').trim();

    const where = [];
    const params = [];

    if (status && status !== 'all') {
      where.push('li.status = ?');
      params.push(status);
    }

    if (search) {
      where.push(`(
        li.case_reference LIKE ?
        OR li.item_description LIKE ?
        OR li.contact_phone LIKE ?
        OR rr.public_id LIKE ?
        OR rr.passenger_name LIKE ?
        OR rr.driver_name LIKE ?
        OR rr.pickup_label LIKE ?
        OR rr.dropoff_label LIKE ?
      )`);
      const likeValue = `%${search}%`;
      params.push(likeValue, likeValue, likeValue, likeValue, likeValue, likeValue, likeValue, likeValue);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const rows = await query(
      `SELECT
         li.id,
         li.ride_request_id,
         li.ride_public_id,
         li.passenger_user_id,
         li.driver_user_id,
         li.item_description,
         li.contact_phone,
         li.case_reference,
         li.case_priority,
         li.status,
         li.admin_note,
         li.assigned_admin_id,
         li.follow_up_status,
         li.follow_up_note,
         li.follow_up_due_at,
         li.last_followed_up_at,
         li.resolved_at,
         li.created_at,
         li.updated_at,
         rr.public_id AS trip_public_id,
         rr.passenger_name,
         rr.driver_name,
         rr.pickup_label,
         rr.dropoff_label
       FROM ride_lost_items li
       LEFT JOIN ride_requests rr
         ON rr.id = li.ride_request_id
       ${whereSql}
       ORDER BY
         CASE li.status
           WHEN 'open' THEN 0
           WHEN 'contacted' THEN 1
           WHEN 'returned' THEN 2
           ELSE 3
         END,
         CASE li.case_priority
           WHEN 'high' THEN 0
           ELSE 1
         END,
         li.created_at DESC,
         li.id DESC`,
      params,
    );

    return res.json({
      lostItems: (rows || []).map((row) => ({
        id: row.id,
        rideRequestId: row.ride_request_id,
        ridePublicId: row.ride_public_id || row.trip_public_id || null,
        passengerUserId: row.passenger_user_id || null,
        driverUserId: row.driver_user_id || null,
        itemDescription: row.item_description,
        contactPhone: row.contact_phone || null,
        caseReference: row.case_reference || null,
        casePriority: row.case_priority || 'normal',
        status: row.status,
        adminNote: row.admin_note || null,
        assignedAdminId: row.assigned_admin_id === null ? null : Number(row.assigned_admin_id),
        followUpStatus: row.follow_up_status || 'pending',
        followUpNote: row.follow_up_note || null,
        followUpDueAt: row.follow_up_due_at || null,
        lastFollowedUpAt: row.last_followed_up_at || null,
        resolvedAt: row.resolved_at || null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
        rider: row.passenger_name || 'Passenger',
        driver: row.driver_name || 'No driver assigned',
        route: `${row.pickup_label || '-'} -> ${row.dropoff_label || '-'}`,
      })),
    });
  } catch (err) {
    console.error('GET /api/admin/rides/lost-items', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/lost-items/:lostItemId', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const lostItemId = Number(req.params.lostItemId);
    if (!Number.isFinite(lostItemId) || lostItemId <= 0) {
      return res.status(400).json({ error: 'Valid lost item id is required' });
    }

    const status = String(req.body?.status || '').trim().toLowerCase();
    const followUpStatus = String(req.body?.followUpStatus || '').trim().toLowerCase();
    const adminNote = String(req.body?.adminNote || '').trim();
    const followUpNote = String(req.body?.followUpNote || '').trim();
    const casePriority = String(req.body?.casePriority || '').trim().toLowerCase();
    const followUpDueAt = String(req.body?.followUpDueAt || '').trim() || null;

    if (status && !['open', 'contacted', 'returned', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid lost item status' });
    }
    if (followUpStatus && !['pending', 'contacted', 'resolved', 'closed'].includes(followUpStatus)) {
      return res.status(400).json({ error: 'Invalid follow-up status' });
    }
    if (casePriority && !['normal', 'high'].includes(casePriority)) {
      return res.status(400).json({ error: 'Invalid case priority' });
    }

    await query(
      `UPDATE ride_lost_items
       SET status = COALESCE(NULLIF(?, ''), status),
           admin_note = ?,
           case_priority = COALESCE(NULLIF(?, ''), case_priority),
           assigned_admin_id = ?,
           follow_up_status = COALESCE(NULLIF(?, ''), follow_up_status),
           follow_up_note = ?,
           follow_up_due_at = ?,
           last_followed_up_at = CURRENT_TIMESTAMP,
           resolved_at = CASE
             WHEN COALESCE(NULLIF(?, ''), status) IN ('returned', 'closed') OR COALESCE(NULLIF(?, ''), follow_up_status) IN ('resolved', 'closed')
               THEN COALESCE(resolved_at, CURRENT_TIMESTAMP)
             ELSE resolved_at
           END
       WHERE id = ?`,
      [
        status,
        adminNote || null,
        casePriority,
        req.admin.id,
        followUpStatus,
        followUpNote || null,
        followUpDueAt,
        status,
        followUpStatus,
        lostItemId,
      ]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/admin/rides/lost-items/:lostItemId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/panic-alerts/:alertId', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const alertId = Number(req.params.alertId);
    if (!Number.isFinite(alertId) || alertId <= 0) {
      return res.status(400).json({ error: 'Valid panic alert id is required' });
    }

    const status = normalizePanicAlertStatus(req.body?.status);
    const followUpStatus = normalizePanicFollowUpStatus(req.body?.followUpStatus);
    const adminNote = String(req.body?.adminNote || '').trim();
    const followUpNote = String(req.body?.followUpNote || '').trim();
    const casePriority = normalizePanicCasePriority(req.body?.casePriority);
    const followUpDueAt = String(req.body?.followUpDueAt || '').trim() || null;

    if (status && !['open', 'reviewed', 'resolved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid panic alert status' });
    }
    if (followUpStatus && !['pending', 'contacted', 'monitoring', 'police_alerted', 'resolved'].includes(followUpStatus)) {
      return res.status(400).json({ error: 'Invalid follow-up status' });
    }
    if (casePriority && !['high', 'critical'].includes(casePriority)) {
      return res.status(400).json({ error: 'Invalid case priority' });
    }

    await query(
      `UPDATE ride_panic_alerts
       SET status = COALESCE(NULLIF(?, ''), status),
           admin_note = ?,
           case_priority = COALESCE(NULLIF(?, ''), case_priority),
           assigned_admin_id = ?,
           follow_up_status = COALESCE(NULLIF(?, ''), follow_up_status),
           follow_up_note = ?,
           follow_up_due_at = ?,
           last_followed_up_at = CURRENT_TIMESTAMP,
           resolved_at = CASE
             WHEN COALESCE(NULLIF(?, ''), status) = 'resolved' OR COALESCE(NULLIF(?, ''), follow_up_status) = 'resolved'
               THEN COALESCE(resolved_at, CURRENT_TIMESTAMP)
             ELSE resolved_at
           END
       WHERE id = ?`,
      [
        status,
        adminNote || null,
        casePriority,
        req.admin.id,
        followUpStatus,
        followUpNote || null,
        followUpDueAt,
        status,
        followUpStatus,
        alertId,
      ]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/admin/rides/panic-alerts/:alertId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:rideId', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    if (!rideId) {
      return res.status(400).json({ error: 'Invalid ride id' });
    }

    const [rideRows, lostItems, panicAlerts] = await Promise.all([
      query(
        `SELECT
        ride_requests.id,
        ride_requests.public_id,
        ride_requests.passenger_user_id,
        ride_requests.passenger_name,
        ride_requests.passenger_phone,
        ride_requests.passenger_count,
        ride_requests.driver_user_id,
        ride_requests.driver_name,
        ride_requests.requested_tier_key,
        ride_requests.requested_tier_name,
        ride_requests.pickup_label,
        ride_requests.dropoff_label,
        ride_requests.intermediate_stops_json,
        ride_requests.current_stop_index,
        ride_requests.pickup_lat,
        ride_requests.pickup_lng,
        ride_requests.dropoff_lat,
        ride_requests.dropoff_lng,
        ride_requests.route_polyline,
        ride_requests.route_distance_km,
        ride_requests.route_duration_minutes,
        ride_requests.estimated_distance_km,
        ride_requests.estimated_minutes,
        ride_requests.estimated_amount,
        ride_requests.original_estimated_amount,
        ride_requests.discount_amount,
        ride_requests.final_estimated_amount,
        ride_requests.driver_reimbursement_amount,
        ride_requests.discount_code,
        ride_requests.tip_amount,
        ride_requests.country_code,
        ride_requests.currency_code,
        ride_requests.status,
        ride_requests.requested_at,
        ride_requests.assigned_at,
        ride_requests.arrived_at,
        ride_requests.started_at,
        ride_requests.completed_at,
        ride_requests.actual_distance_km,
        ride_requests.actual_minutes,
        ride_requests.cancelled_at,
        ride_requests.cancellation_reason,
        ride_requests.cancelled_by,
        ride_requests.safety_pin_required,
        ride_requests.safety_pin_encrypted,
        ride_requests.safety_pin_verified_at,
        ride_requests.safety_pin_attempts,
        da.current_lat AS driver_current_lat,
        da.current_lng AS driver_current_lng,
        da.last_seen_at AS driver_last_seen_at,
        ride_requests.passenger_driver_rating,
        ride_requests.passenger_driver_review,
        ride_requests.passenger_driver_feedback_tags,
        ride_requests.passenger_driver_rated_at,
        ride_requests.driver_passenger_rating,
        ride_requests.driver_passenger_review,
        ride_requests.driver_passenger_feedback_tags,
        ride_requests.driver_passenger_rated_at,
        ride_requests.booking_source,
        ride_requests.dispatched_by_admin_id
      FROM ride_requests
      LEFT JOIN driver_availability da ON da.driver_user_id = ride_requests.driver_user_id
      WHERE ride_requests.public_id = ? OR ride_requests.id = ?
      LIMIT 1`,
        [rideId, Number(rideId) || -1]
      ),
      query(
        `SELECT
           id,
           item_description,
           contact_phone,
           case_reference,
           case_priority,
           status,
           admin_note,
           assigned_admin_id,
           follow_up_status,
           follow_up_note,
           follow_up_due_at,
           last_followed_up_at,
           resolved_at,
           created_at,
           updated_at
         FROM ride_lost_items
         WHERE ride_public_id = ? OR ride_request_id = ?
         ORDER BY created_at DESC, id DESC`,
        [rideId, Number(rideId) || -1]
      ),
      query(
        `SELECT
           id,
           actor_role,
           actor_user_id,
           actor_name,
           ride_status,
           alert_stage,
           message,
           case_reference,
           case_priority,
           latitude,
           longitude,
           status,
           admin_note,
           assigned_admin_id,
           follow_up_status,
           follow_up_note,
           follow_up_due_at,
           last_followed_up_at,
           resolved_at,
           created_at,
           updated_at
         FROM ride_panic_alerts
         WHERE ride_public_id = ? OR ride_request_id = ?
         ORDER BY created_at DESC, id DESC`,
        [rideId, Number(rideId) || -1]
      ),
    ]);

    const row = rideRows?.[0];

    if (!row) {
      return res.status(404).json({ error: 'Ride not found' });
    }

    const driverResponses = await query(
      `SELECT
         rr.id,
         rr.driver_user_id,
         rr.status,
         rr.responded_at,
         rr.selected_at,
         rr.viewed_at,
         rr.opened_at,
         rr.accepted_at,
         rr.online_at_offer,
         rr.recently_active_at_offer,
         rr.last_seen_at_offer,
         rr.driver_lat_at_offer,
         rr.driver_lng_at_offer,
         rr.straight_line_distance_km,
         rr.road_distance_km,
         rr.road_duration_minutes,
         rr.road_distance_source,
         rr.created_at,
         rr.updated_at,
         da.driver_name,
         da.phone_number,
         da.vehicle_make,
         da.vehicle_model,
         da.vehicle_tier_name,
         da.number_plate
       FROM ride_request_driver_responses rr
       LEFT JOIN driver_availability da
         ON BINARY da.driver_user_id = BINARY rr.driver_user_id
       WHERE rr.ride_request_id = ?
       ORDER BY
         CASE rr.status
           WHEN 'selected' THEN 0
           WHEN 'accepted' THEN 1
           WHEN 'pending' THEN 2
           WHEN 'declined' THEN 3
           ELSE 4
         END,
         COALESCE(rr.responded_at, rr.viewed_at, rr.created_at) ASC,
         rr.id ASC`,
      [Number(row.id)]
    );
    const cancellationCommissionReserve = await getDriverCancellationReserveByRide(Number(row.id));

    return res.json({
      ride: {
        id: row.id,
        publicId: row.public_id,
        rider: row.passenger_name || 'Passenger',
        riderPhone: row.passenger_phone || null,
        riderUserId: row.passenger_user_id || null,
        passengerCount: Number(row.passenger_count || 1),
        driver: row.driver_name || 'No driver assigned',
        driverUserId: row.driver_user_id || null,
        status: mapRideStatus(row.status),
        rawStatus: row.status,
        tierKey: row.requested_tier_key || null,
        tierName: row.requested_tier_name || null,
        pickupLabel: row.pickup_label,
        dropoffLabel: row.dropoff_label,
        ...buildRideStopsPayload(row),
        pickupLat: row.pickup_lat === null ? null : Number(row.pickup_lat),
        pickupLng: row.pickup_lng === null ? null : Number(row.pickup_lng),
        dropoffLat: row.dropoff_lat === null ? null : Number(row.dropoff_lat),
        dropoffLng: row.dropoff_lng === null ? null : Number(row.dropoff_lng),
        routePolyline: row.route_polyline || null,
        routeDistanceKm: row.route_distance_km === null ? null : Number(row.route_distance_km),
        routeDurationMinutes: row.route_duration_minutes === null ? null : Number(row.route_duration_minutes),
        estimatedDistanceKm: Number(row.estimated_distance_km || 0),
        estimatedMinutes: Number(row.estimated_minutes || 0),
        estimatedAmount: Number(row.final_estimated_amount || row.estimated_amount || 0),
        originalEstimatedAmount: Number(row.original_estimated_amount || row.estimated_amount || 0),
        discountAmount: Number(row.discount_amount || 0),
        driverReimbursementAmount: Number(row.driver_reimbursement_amount || 0),
        discountCode: row.discount_code || null,
        tipAmount: Number(row.tip_amount || 0),
        totalAmount: Number(row.final_estimated_amount || row.estimated_amount || 0) + Number(row.tip_amount || 0),
        countryCode: row.country_code || 'ZW',
        currencyCode: row.currency_code || (row.country_code === 'ZA' ? 'ZAR' : 'USD'),
        requestedAt: row.requested_at || null,
        assignedAt: row.assigned_at || null,
        arrivedAt: row.arrived_at || null,
        startedAt: row.started_at || null,
        completedAt: row.completed_at || null,
        actualDistanceKm: row.actual_distance_km === null ? null : Number(row.actual_distance_km),
        actualMinutes: row.actual_minutes === null ? null : Number(row.actual_minutes),
        cancelledAt: row.cancelled_at || null,
        cancellationReason: row.cancellation_reason || null,
        cancelledBy: resolveCancelledBy(row),
        cancelledByLabel: formatCancelledByLabel(resolveCancelledBy(row)),
        canCancel: ADMIN_CANCELLABLE_STATUSES.includes(String(row.status || '').trim().toLowerCase()),
        ...buildAdminSafetyPinPayload(row),
        driverCurrentLat: row.driver_current_lat === null ? null : Number(row.driver_current_lat),
        driverCurrentLng: row.driver_current_lng === null ? null : Number(row.driver_current_lng),
        driverLastSeenAt: row.driver_last_seen_at || null,
        passengerDriverRating: row.passenger_driver_rating === null ? null : Number(row.passenger_driver_rating),
        passengerDriverReview: row.passenger_driver_review || '',
        passengerDriverFeedbackTags: (() => {
          try {
            const parsed = JSON.parse(row.passenger_driver_feedback_tags || '[]');
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })(),
        passengerDriverRatedAt: row.passenger_driver_rated_at || null,
        driverPassengerRating: row.driver_passenger_rating === null ? null : Number(row.driver_passenger_rating),
        driverPassengerReview: row.driver_passenger_review || '',
        driverPassengerFeedbackTags: (() => {
          try {
            const parsed = JSON.parse(row.driver_passenger_feedback_tags || '[]');
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })(),
        driverPassengerRatedAt: row.driver_passenger_rated_at || null,
        cancellationCommissionReserve,
        bookingSource: String(row.booking_source || 'app').trim().toLowerCase() || 'app',
        isAdminDispatch: isAdminDispatchedRide(row),
        canAssignAcceptedDriver: isAdminDispatchedRide(row)
          && ['requested', 'driver_found'].includes(String(row.status || '').trim().toLowerCase())
          && !row.driver_user_id,
        driverRequestStats: {
          roadAuditRadiusKm: DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM,
          presenceSnapshotAvailable: driverResponses.some((responseRow) => responseRow.recently_active_at_offer !== null),
          distanceSnapshotAvailable: driverResponses.some((responseRow) => responseRow.driver_lat_at_offer !== null),
          offeredCount: driverResponses.length,
          onlineAtOfferCount: driverResponses.filter((responseRow) => responseRow.online_at_offer === null || Boolean(responseRow.online_at_offer)).length,
          recentlyActiveAtOfferCount: driverResponses.filter((responseRow) => Boolean(responseRow.recently_active_at_offer)).length,
          openedCount: driverResponses.filter((responseRow) => Boolean(responseRow.opened_at)).length,
          acceptedCount: driverResponses.filter((responseRow) => Boolean(responseRow.accepted_at)).length,
          withinRoadRadiusCount: driverResponses.filter((responseRow) => (
            responseRow.road_distance_source === 'osm'
            && responseRow.road_distance_km !== null
            && Number(responseRow.road_distance_km) <= DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM
          )).length,
          withinRoadRadiusDidNotAcceptCount: driverResponses.filter((responseRow) => (
            responseRow.road_distance_source === 'osm'
            && responseRow.road_distance_km !== null
            && Number(responseRow.road_distance_km) <= DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM
            && !responseRow.accepted_at
          )).length,
        },
        acceptedDrivers: (driverResponses || [])
          .map((responseRow) => ({
            id: responseRow.id,
            driverUserId: responseRow.driver_user_id,
            driverName: responseRow.driver_name || 'Driver',
            driverPhone: responseRow.phone_number || null,
            vehicleLabel: [responseRow.vehicle_make, responseRow.vehicle_model, responseRow.number_plate]
              .filter(Boolean)
              .join(' ')
              .trim() || null,
            tierName: responseRow.vehicle_tier_name || null,
            status: String(responseRow.status || '').trim().toLowerCase() || 'pending',
            viewedAt: responseRow.viewed_at || null,
            openedAt: responseRow.opened_at || null,
            acceptedAt: responseRow.accepted_at || null,
            onlineAtOffer: responseRow.online_at_offer === null ? null : Boolean(responseRow.online_at_offer),
            recentlyActiveAtOffer: responseRow.recently_active_at_offer === null ? null : Boolean(responseRow.recently_active_at_offer),
            lastSeenAtOffer: responseRow.last_seen_at_offer || null,
            respondedAt: responseRow.responded_at || null,
            selectedAt: responseRow.selected_at || null,
            createdAt: responseRow.created_at || null,
            updatedAt: responseRow.updated_at || null,
          }))
          .filter((item) => item.status === 'accepted' || item.status === 'selected'),
        driverResponses: (driverResponses || []).map((responseRow) => ({
          id: responseRow.id,
          driverUserId: responseRow.driver_user_id,
          driverName: responseRow.driver_name || 'Driver',
          driverPhone: responseRow.phone_number || null,
          vehicleLabel: [responseRow.vehicle_make, responseRow.vehicle_model, responseRow.number_plate]
            .filter(Boolean)
            .join(' ')
            .trim() || null,
          tierName: responseRow.vehicle_tier_name || null,
          status: String(responseRow.status || '').trim().toLowerCase() || 'pending',
          viewedAt: responseRow.viewed_at || null,
          openedAt: responseRow.opened_at || null,
          acceptedAt: responseRow.accepted_at || null,
          onlineAtOffer: responseRow.online_at_offer === null ? null : Boolean(responseRow.online_at_offer),
          recentlyActiveAtOffer: responseRow.recently_active_at_offer === null ? null : Boolean(responseRow.recently_active_at_offer),
          lastSeenAtOffer: responseRow.last_seen_at_offer || null,
          driverLatAtOffer: responseRow.driver_lat_at_offer === null ? null : Number(responseRow.driver_lat_at_offer),
          driverLngAtOffer: responseRow.driver_lng_at_offer === null ? null : Number(responseRow.driver_lng_at_offer),
          straightLineDistanceKm: responseRow.straight_line_distance_km === null ? null : Number(responseRow.straight_line_distance_km),
          roadDistanceKm: responseRow.road_distance_km === null ? null : Number(responseRow.road_distance_km),
          roadDurationMinutes: responseRow.road_duration_minutes === null ? null : Number(responseRow.road_duration_minutes),
          roadDistanceSource: responseRow.road_distance_source || null,
          withinRoadRadius: responseRow.road_distance_source === 'osm'
            && responseRow.road_distance_km !== null
            && Number(responseRow.road_distance_km) <= DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM,
          didNotAccept: !responseRow.accepted_at,
          respondedAt: responseRow.responded_at || null,
          selectedAt: responseRow.selected_at || null,
          createdAt: responseRow.created_at || null,
          updatedAt: responseRow.updated_at || null,
        })),
      },
      lostItems: (lostItems || []).map((item) => ({
        id: item.id,
        itemDescription: item.item_description,
        contactPhone: item.contact_phone || null,
        caseReference: item.case_reference || null,
        casePriority: item.case_priority || 'normal',
        status: item.status,
        adminNote: item.admin_note || null,
        assignedAdminId: item.assigned_admin_id === null ? null : Number(item.assigned_admin_id),
        followUpStatus: item.follow_up_status || 'pending',
        followUpNote: item.follow_up_note || null,
        followUpDueAt: item.follow_up_due_at || null,
        lastFollowedUpAt: item.last_followed_up_at || null,
        resolvedAt: item.resolved_at || null,
        createdAt: item.created_at || null,
        updatedAt: item.updated_at || null,
      })),
      panicAlerts: (panicAlerts || []).map((alert) => ({
        id: alert.id,
        actorRole: alert.actor_role,
        actorUserId: alert.actor_user_id,
        actorName: alert.actor_name || null,
        rideStatus: alert.ride_status,
        alertStage: alert.alert_stage || null,
        message: alert.message || null,
        caseReference: alert.case_reference || null,
        casePriority: alert.case_priority || 'critical',
        latitude: alert.latitude === null ? null : Number(alert.latitude),
        longitude: alert.longitude === null ? null : Number(alert.longitude),
        status: alert.status,
        adminNote: alert.admin_note || null,
        assignedAdminId: alert.assigned_admin_id === null ? null : Number(alert.assigned_admin_id),
        followUpStatus: alert.follow_up_status || 'pending',
        followUpNote: alert.follow_up_note || null,
        followUpDueAt: alert.follow_up_due_at || null,
        lastFollowedUpAt: alert.last_followed_up_at || null,
        resolvedAt: alert.resolved_at || null,
        createdAt: alert.created_at || null,
        updatedAt: alert.updated_at || null,
      })),
    });
  } catch (err) {
    console.error('GET /api/admin/rides/:rideId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/:rideId/assign-driver', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    const driverUserId = String(req.body?.driverUserId || '').trim();
    if (!rideId) {
      return res.status(400).json({ error: 'Invalid ride id' });
    }
    if (!driverUserId) {
      return res.status(400).json({ error: 'Choose a driver to assign' });
    }

    const [ride] = await query(
      `SELECT *
       FROM ride_requests
       WHERE public_id = ? OR id = ?
       LIMIT 1`,
      [rideId, Number(rideId) || -1]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride not found' });
    }
    if (!isAdminDispatchedRide(ride)) {
      return res.status(409).json({ error: 'Only admin-booked passenger rides can be assigned from here' });
    }
    if (!['requested', 'driver_found'].includes(String(ride.status || '')) || ride.driver_user_id) {
      return res.status(409).json({ error: 'This ride already has a driver or is no longer open' });
    }

    const [acceptedOffer] = await query(
      `SELECT id, status
       FROM ride_request_driver_responses
       WHERE ride_request_id = ?
         AND driver_user_id = ?
         AND status = 'accepted'
       LIMIT 1`,
      [ride.id, driverUserId]
    );
    if (!acceptedOffer) {
      return res.status(409).json({ error: 'That driver has not accepted this ride yet' });
    }

    const [availability] = await query(
      `SELECT *
       FROM driver_availability
       WHERE driver_user_id = ?
       LIMIT 1`,
      [driverUserId]
    );
    if (!availability) {
      return res.status(404).json({ error: 'Driver availability record not found' });
    }

    const assignment = await assignAcceptedDriverToRide({
      ride,
      driverUserId,
      driverAvailability: availability,
    });

    return res.json({
      ok: true,
      rideRequest: {
        id: ride.id,
        status: 'driver_assigned',
        driverUserId,
        driverDistanceKm: assignment.driverDistanceKm,
        driverEtaMinutes: assignment.driverEtaMinutes,
      },
    });
  } catch (err) {
    console.error('PATCH /api/admin/rides/:rideId/assign-driver', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Server error' });
  }
});

router.patch('/:rideId/cancellation-reserve', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    if (!rideId) return res.status(400).json({ error: 'Invalid ride id' });

    const [ride] = await query(
      `SELECT id, status FROM ride_requests
       WHERE public_id = ? OR id = ?
       LIMIT 1`,
      [rideId, Number(rideId) || -1]
    );
    if (!ride) return res.status(404).json({ error: 'Ride not found' });
    if (!['cancelled', 'expired'].includes(String(ride.status || '').trim().toLowerCase())) {
      return res.status(409).json({ error: 'Commission reserves can only be manually reviewed after a ride is cancelled.' });
    }

    const reserve = await reviewDriverCancellationReserve({
      rideRequestId: Number(ride.id),
      action: req.body?.action,
      adminId: req.admin?.id,
      adminName: req.admin?.full_name || req.admin?.email || 'Admin',
      note: req.body?.note,
    });
    const refunded = reserve.status === 'refunded';
    await notifyUserPush(reserve.driverUserId, {
      title: refunded ? 'Cancellation approved' : 'Cancellation review completed',
      body: refunded
        ? `${reserve.currency} ${reserve.reservedAmount.toFixed(2)} has been returned to your wallet.`
        : `${reserve.currency} ${reserve.reservedAmount.toFixed(2)} was kept as the cancellation commission.`,
      data: {
        type: 'driver_cancellation_reserve_review',
        rideRequestId: reserve.rideRequestId,
        reserveStatus: reserve.status,
      },
    });
    return res.json({ ok: true, reserve });
  } catch (err) {
    console.error('PATCH /api/admin/rides/:rideId/cancellation-reserve', err);
    return res.status(Number(err?.status) || 500).json({ error: err?.message || 'Server error' });
  }
});

router.patch('/:rideId/cancel', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    if (!rideId) {
      return res.status(400).json({ error: 'Invalid ride id' });
    }

    const reasonInput = String(req.body?.reason || '').trim();
    const reason = reasonInput || 'Admin cancelled';
    const adminLabel = String(req.admin?.full_name || req.admin?.email || 'Admin').trim() || 'Admin';

    const [existing] = await query(
      `SELECT
         id,
         public_id,
         status,
         passenger_user_id,
         driver_user_id
       FROM ride_requests
       WHERE public_id = ? OR id = ?
       LIMIT 1`,
      [rideId, Number(rideId) || -1]
    );

    if (!existing) {
      return res.status(404).json({ error: 'Ride not found' });
    }

    const status = String(existing.status || '').trim().toLowerCase();
    if (!ADMIN_CANCELLABLE_STATUSES.includes(status)) {
      return res.status(409).json({
        error: `This ride cannot be cancelled while it is ${status || 'closed'}.`,
      });
    }

    const result = await query(
      `UPDATE ride_requests
       SET status = 'cancelled',
           cancellation_reason = ?,
           cancelled_by = 'admin',
           cancelled_at = CURRENT_TIMESTAMP
       WHERE id = ?
         AND status IN ('requested', 'driver_found', 'driver_assigned', 'driver_arrived', 'in_progress')`,
      [`${reason} (by ${adminLabel})`, existing.id]
    );

    if (!Number(result?.affectedRows || 0)) {
      return res.status(409).json({ error: 'Ride could not be cancelled. It may have already closed.' });
    }

    const affectedDrivers = await query(
      `SELECT driver_user_id
       FROM ride_request_driver_responses
       WHERE ride_request_id = ?`,
      [existing.id]
    );

    const notifiedDriverIds = new Set();
    for (const row of affectedDrivers || []) {
      const driverUserId = row?.driver_user_id;
      if (!driverUserId || notifiedDriverIds.has(driverUserId)) continue;
      notifiedDriverIds.add(driverUserId);
      emitRideRequestRemovedFromDriver(driverUserId, {
        rideRequestId: existing.id,
        reason: 'admin_cancelled',
      });
      emitRideStatusToDriver(driverUserId, {
        rideRequestId: existing.id,
        status: 'cancelled',
        cancelledBy: 'admin',
      });
      await notifyUserPush(driverUserId, {
        title: 'Ride cancelled',
        body: 'An admin cancelled this trip.',
        data: {
          type: 'ride_status',
          status: 'cancelled',
          rideRequestId: existing.id,
          cancelledBy: 'admin',
        },
      });
    }

    if (existing.driver_user_id && !notifiedDriverIds.has(existing.driver_user_id)) {
      emitRideRequestRemovedFromDriver(existing.driver_user_id, {
        rideRequestId: existing.id,
        reason: 'admin_cancelled',
      });
      emitRideStatusToDriver(existing.driver_user_id, {
        rideRequestId: existing.id,
        status: 'cancelled',
        cancelledBy: 'admin',
      });
      await notifyUserPush(existing.driver_user_id, {
        title: 'Ride cancelled',
        body: 'An admin cancelled this trip.',
        data: {
          type: 'ride_status',
          status: 'cancelled',
          rideRequestId: existing.id,
          cancelledBy: 'admin',
        },
      });
    }

    if (existing.passenger_user_id) {
      emitRideStatusToPassenger(existing.passenger_user_id, {
        rideRequestId: existing.id,
        status: 'cancelled',
        cancelledBy: 'admin',
      });
      await notifyUserPush(existing.passenger_user_id, {
        title: 'Ride cancelled',
        body: 'Support cancelled your trip. Open the app for details.',
        data: {
          type: 'ride_status',
          status: 'cancelled',
          rideRequestId: existing.id,
          cancelledBy: 'admin',
        },
      });
    }

    const [updated] = await query(
      `SELECT id, public_id, status, cancellation_reason, cancelled_by, cancelled_at
       FROM ride_requests
       WHERE id = ?
       LIMIT 1`,
      [existing.id]
    );

    return res.json({
      ok: true,
      ride: {
        id: updated?.id || existing.id,
        publicId: updated?.public_id || existing.public_id,
        status: mapRideStatus(updated?.status || 'cancelled'),
        rawStatus: updated?.status || 'cancelled',
        cancellationReason: updated?.cancellation_reason || null,
        cancelledBy: resolveCancelledBy(updated || { cancelled_by: 'admin', status: 'cancelled' }),
        cancelledByLabel: formatCancelledByLabel(
          resolveCancelledBy(updated || { cancelled_by: 'admin', status: 'cancelled' })
        ),
        cancelledAt: updated?.cancelled_at || null,
        canCancel: false,
      },
    });
  } catch (err) {
    console.error('PATCH /api/admin/rides/:rideId/cancel', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/:rideId/lost-items/:lostItemId', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    const lostItemId = Number(req.params.lostItemId);
    if (!rideId || !Number.isFinite(lostItemId) || lostItemId <= 0) {
      return res.status(400).json({ error: 'Valid ride and lost item ids are required' });
    }

    const status = String(req.body?.status || '').trim().toLowerCase();
    const followUpStatus = String(req.body?.followUpStatus || '').trim().toLowerCase();
    const adminNote = String(req.body?.adminNote || '').trim();
    const followUpNote = String(req.body?.followUpNote || '').trim();
    const casePriority = String(req.body?.casePriority || '').trim().toLowerCase();
    const followUpDueAt = String(req.body?.followUpDueAt || '').trim() || null;

    if (status && !['open', 'contacted', 'returned', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid lost item status' });
    }
    if (followUpStatus && !['pending', 'contacted', 'resolved', 'closed'].includes(followUpStatus)) {
      return res.status(400).json({ error: 'Invalid follow-up status' });
    }
    if (casePriority && !['normal', 'high'].includes(casePriority)) {
      return res.status(400).json({ error: 'Invalid case priority' });
    }

    await query(
      `UPDATE ride_lost_items
       SET status = COALESCE(NULLIF(?, ''), status),
           admin_note = ?,
           case_priority = COALESCE(NULLIF(?, ''), case_priority),
           assigned_admin_id = ?,
           follow_up_status = COALESCE(NULLIF(?, ''), follow_up_status),
           follow_up_note = ?,
           follow_up_due_at = ?,
           last_followed_up_at = CURRENT_TIMESTAMP,
           resolved_at = CASE
             WHEN COALESCE(NULLIF(?, ''), status) IN ('returned', 'closed') OR COALESCE(NULLIF(?, ''), follow_up_status) IN ('resolved', 'closed')
               THEN COALESCE(resolved_at, CURRENT_TIMESTAMP)
             ELSE resolved_at
           END
       WHERE id = ?
         AND (ride_public_id = ? OR ride_request_id = ?)`,
      [
        status,
        adminNote || null,
        casePriority,
        req.admin.id,
        followUpStatus,
        followUpNote || null,
        followUpDueAt,
        status,
        followUpStatus,
        lostItemId,
        rideId,
        Number(rideId) || -1,
      ]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/admin/rides/:rideId/lost-items/:lostItemId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/:rideId/panic-alerts/:alertId', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    const alertId = Number(req.params.alertId);
    if (!rideId || !Number.isFinite(alertId) || alertId <= 0) {
      return res.status(400).json({ error: 'Valid ride and alert ids are required' });
    }

    const status = String(req.body?.status || '').trim().toLowerCase();
    const followUpStatus = String(req.body?.followUpStatus || '').trim().toLowerCase();
    const adminNote = String(req.body?.adminNote || '').trim();
    const followUpNote = String(req.body?.followUpNote || '').trim();
    const casePriority = String(req.body?.casePriority || '').trim().toLowerCase();
    const followUpDueAt = String(req.body?.followUpDueAt || '').trim() || null;

    if (status && !['open', 'reviewed', 'resolved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid panic alert status' });
    }
    if (followUpStatus && !['pending', 'contacted', 'monitoring', 'police_alerted', 'resolved'].includes(followUpStatus)) {
      return res.status(400).json({ error: 'Invalid follow-up status' });
    }
    if (casePriority && !['high', 'critical'].includes(casePriority)) {
      return res.status(400).json({ error: 'Invalid case priority' });
    }

    await query(
      `UPDATE ride_panic_alerts
       SET status = COALESCE(NULLIF(?, ''), status),
           admin_note = ?,
           case_priority = COALESCE(NULLIF(?, ''), case_priority),
           assigned_admin_id = ?,
           follow_up_status = COALESCE(NULLIF(?, ''), follow_up_status),
           follow_up_note = ?,
           follow_up_due_at = ?,
           last_followed_up_at = CURRENT_TIMESTAMP,
           resolved_at = CASE
             WHEN COALESCE(NULLIF(?, ''), status) = 'resolved' OR COALESCE(NULLIF(?, ''), follow_up_status) = 'resolved'
               THEN COALESCE(resolved_at, CURRENT_TIMESTAMP)
             ELSE resolved_at
           END
       WHERE id = ?
         AND (ride_public_id = ? OR ride_request_id = ?)`,
      [
        status,
        adminNote || null,
        casePriority,
        req.admin.id,
        followUpStatus,
        followUpNote || null,
        followUpDueAt,
        status,
        followUpStatus,
        alertId,
        rideId,
        Number(rideId) || -1,
      ]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/admin/rides/:rideId/panic-alerts/:alertId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:rideId/authority-share', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const ride = await resolveRideForAdminShare(req.params.rideId);
    if (!ride) {
      return res.status(404).json({ error: 'Ride not found' });
    }
    const link = await getActiveAdminShareLink(ride.id);
    return res.json({
      shareLink: serializeAdminShareLink(link, req),
    });
  } catch (err) {
    console.error('GET /api/admin/rides/:rideId/authority-share', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:rideId/authority-share', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const ride = await resolveRideForAdminShare(req.params.rideId);
    if (!ride) {
      return res.status(404).json({ error: 'Ride not found' });
    }

    const result = await createOrRefreshAdminShareLink({
      ride,
      adminId: req.admin?.id || null,
      adminEmail: req.admin?.email || null,
      recipientNote: req.body?.recipientNote || req.body?.note || null,
      ttlHours: req.body?.ttlHours,
      req,
    });

    return res.status(result.created ? 201 : 200).json({
      shareLink: serializeAdminShareLink(result.link, req),
      created: result.created,
    });
  } catch (err) {
    console.error('POST /api/admin/rides/:rideId/authority-share', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:rideId/authority-share', requireAdminAuth, requirePermission('ride_ops.read'), async (req, res) => {
  try {
    const ride = await resolveRideForAdminShare(req.params.rideId);
    if (!ride) {
      return res.status(404).json({ error: 'Ride not found' });
    }
    await revokeAdminShareLinks(ride.id);
    return res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/rides/:rideId/authority-share', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

export default router;
