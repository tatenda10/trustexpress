import crypto from 'crypto';
import { query } from '../db/connection.js';
import { getUserStore } from './user-store.js';
import { toAppUser } from './users.js';
import { fetchCachedDirections } from './maps-directions.js';
import { fetchCachedPlaceAutocomplete, fetchCachedPlaceDetails } from './maps-places.js';
import { normalizePaymentMethod } from './payment-method.js';
import { normalizePhoneNumber } from './phone-number.js';
import { getTierMaxPassengerCount, parseRequiredPassengerCount } from './ride-passenger-count.js';
import { sanitizeIntermediateStops, stringifyIntermediateStops } from './ride-stops.js';
import {
  BULAWAYO_CENTER_COORDINATE,
  getServiceAreaForCoordinateFromDb,
  listActiveServiceAreas,
} from './service-area.js';
import { emitRideRequestToDriver } from './realtime.js';
import {
  calculateTierFare,
  createPendingDriverOffers,
  createPublicRideId,
  loadEligibleDriversForRide,
  loadPassengerTier,
  notifyDriversAboutRideRequest,
} from '../routes/rides.js';

function toCoordinate(value) {
  const latitude = Number(value?.latitude ?? value?.lat);
  const longitude = Number(value?.longitude ?? value?.lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function calculateTierFarePreview(tier, distanceKm) {
  return calculateTierFare(tier, distanceKm);
}

function normalizeCountryCode(value) {
  return String(value || '').trim().toUpperCase() === 'ZA' ? 'ZA' : 'ZW';
}

function currencyForCountry(countryCode) {
  return normalizeCountryCode(countryCode) === 'ZA' ? 'ZAR' : 'USD';
}

async function getCountryServiceAreas(countryCode) {
  const normalizedCountryCode = normalizeCountryCode(countryCode);
  const areas = await listActiveServiceAreas();
  return areas.filter((area) => normalizeCountryCode(area.countryCode) === normalizedCountryCode);
}

async function getCountryServiceAreaLabel(countryCode) {
  const areas = await getCountryServiceAreas(countryCode);
  const labels = areas.map((area) => area.label).filter(Boolean);
  if (!labels.length) return normalizeCountryCode(countryCode) === 'ZA' ? 'South Africa' : 'Zimbabwe';
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

export async function listDispatchRideOptions(countryCode = 'ZW') {
  const normalizedCountryCode = normalizeCountryCode(countryCode);
  const tiers = await query(
    `SELECT
       t.tier_key,
       t.tier_name,
       t.price_per_km,
       t.base_fare,
       t.per_minute_rate,
       t.minimum_fare,
       r.currency_code
     FROM operating_region_pricing_tiers t
     INNER JOIN operating_regions r ON r.id = t.region_id
     WHERE t.is_active = 1
       AND r.is_active = 1
       AND UPPER(COALESCE(r.country_code, 'ZW')) = ?
     ORDER BY t.sort_order ASC, t.id ASC`,
    [normalizedCountryCode]
  );

  const uniqueTiers = Array.from(
    new Map(tiers.map((row) => [String(row.tier_key || '').trim().toLowerCase(), row])).values()
  ).filter((row) => String(row.tier_key || '').trim());

  const serviceAreas = await getCountryServiceAreas(normalizedCountryCode);
  const centerCoordinate = serviceAreas[0]?.centerCoordinate || BULAWAYO_CENTER_COORDINATE;
  const currencyCode = tiers[0]?.currency_code || currencyForCountry(normalizedCountryCode);

  return {
    defaultPaymentMethod: 'cash',
    countryCode: normalizedCountryCode,
    currencyCode,
    centerCoordinate,
    tiers: uniqueTiers.map((row) => ({
      tierKey: row.tier_key,
      tierName: row.tier_name,
      pricePerKm: Number(row.price_per_km || 0),
      baseFare: Number(row.base_fare || 0),
      perMinuteRate: Number(row.per_minute_rate || 0),
      minimumFare: Number(row.minimum_fare || 0),
      maxPassengerCount: getTierMaxPassengerCount(row.tier_key, row.tier_name),
    })),
  };
}

export async function searchDispatchPlaces(queryText, originCoordinate) {
  const result = await fetchCachedPlaceAutocomplete({
    query: String(queryText || '').trim(),
    originCoordinate: toCoordinate(originCoordinate) || BULAWAYO_CENTER_COORDINATE,
  });
  return Array.isArray(result?.suggestions) ? result.suggestions : [];
}

export async function loadDispatchPlaceDetails(placeId) {
  const result = await fetchCachedPlaceDetails({ placeId: String(placeId || '').trim() });
  return result?.place || null;
}

export async function lookupDispatchPassenger(phoneValue, countryCode = null) {
  const normalizedCountryCode = normalizeCountryCode(
    countryCode || (String(phoneValue || '').replace(/\D/g, '').startsWith('27') ? 'ZA' : 'ZW')
  );
  const phone = normalizePhoneNumber(phoneValue, normalizedCountryCode);
  if (!phone.ok) {
    const error = new Error(phone.error);
    error.status = 400;
    throw error;
  }

  let mysqlUser = null
  try {
    const rows = await query(
      `SELECT clerk_user_id, first_name, last_name, phone_number, email
       FROM users
       WHERE phone_number IN (?, ?, ?)
         AND COALESCE(registration_country_code, 'ZW') = ?
       ORDER BY updated_at DESC
       LIMIT 1`,
      [phone.localPhone, phone.e164Phone, phone.e164Phone.replace('+', ''), normalizedCountryCode]
    )
    mysqlUser = rows[0] || null
  } catch {
    try {
      const rows = await query(
        `SELECT clerk_user_id, phone_number, email
         FROM users
         WHERE phone_number IN (?, ?)
           AND COALESCE(registration_country_code, 'ZW') = ?
         LIMIT 1`,
        [phone.localPhone, phone.e164Phone, normalizedCountryCode]
      )
      mysqlUser = rows[0] || null
    } catch {
      mysqlUser = null
    }
  };

  let clerkUser = null;
  try {
    const clerkClient = getUserStore();
    const list = await clerkClient.users.getUserList({ phoneNumber: [phone.e164Phone], limit: 5 });
    clerkUser = list?.data?.[0] || null;
  } catch {
    clerkUser = null;
  }

  const appUser = clerkUser ? toAppUser(clerkUser) : null;
  const fullName = [
    appUser?.first_name || mysqlUser?.first_name,
    appUser?.last_name || mysqlUser?.last_name,
  ].filter(Boolean).join(' ').trim();

  if (!fullName && !mysqlUser && !appUser) {
    return {
      found: false,
      localPhone: phone.localPhone,
      e164Phone: phone.e164Phone,
      name: '',
      passengerUserId: null,
      countryCode: normalizedCountryCode,
      currencyCode: currencyForCountry(normalizedCountryCode),
    };
  }

  return {
    found: true,
    localPhone: phone.localPhone,
    e164Phone: phone.e164Phone,
    name: fullName || 'Passenger',
    passengerUserId: appUser?.clerk_user_id || mysqlUser?.clerk_user_id || null,
    email: appUser?.email || mysqlUser?.email || null,
    countryCode: normalizedCountryCode,
    currencyCode: currencyForCountry(normalizedCountryCode),
  };
}

async function buildDispatchQuote({
  pickupCoordinate,
  dropoffCoordinate,
  pickupLabel,
  dropoffLabel,
  intermediateStops = [],
  selectedTierKey,
  passengerCount,
  paymentMethod: paymentMethodRaw,
  countryCode = 'ZW',
}) {
  const normalizedCountryCode = normalizeCountryCode(countryCode);
  const pickupPoint = toCoordinate(pickupCoordinate);
  const dropoffPoint = toCoordinate(dropoffCoordinate);
  const normalizedIntermediateStops = sanitizeIntermediateStops(intermediateStops);
  const tier = await loadPassengerTier(selectedTierKey, normalizedCountryCode, pickupPoint);
  const paymentMethod = normalizePaymentMethod(paymentMethodRaw) || 'cash';

  if (!String(pickupLabel || '').trim() || !String(dropoffLabel || '').trim() || !tier) {
    const error = new Error('Pickup, drop-off, and a ride type are required');
    error.status = 400;
    throw error;
  }
  if (!pickupPoint || !dropoffPoint) {
    const error = new Error('Valid pickup and drop-off coordinates are required');
    error.status = 400;
    throw error;
  }
  const serviceAreaLabel = await getCountryServiceAreaLabel(normalizedCountryCode);
  const [pickupServiceArea, dropoffServiceArea] = await Promise.all([
    getServiceAreaForCoordinateFromDb(pickupPoint),
    getServiceAreaForCoordinateFromDb(dropoffPoint),
  ]);
  if (
    !pickupServiceArea
    || !dropoffServiceArea
    || normalizeCountryCode(pickupServiceArea.countryCode) !== normalizedCountryCode
    || normalizeCountryCode(dropoffServiceArea.countryCode) !== normalizedCountryCode
  ) {
    const error = new Error(`Trust Express currently supports rides within ${serviceAreaLabel}.`);
    error.status = 422;
    throw error;
  }
  const stopsInServiceArea = await Promise.all(
    normalizedIntermediateStops.map(async (stop) => {
      const area = await getServiceAreaForCoordinateFromDb(stop.coordinate);
      return Boolean(area) && normalizeCountryCode(area.countryCode) === normalizedCountryCode;
    })
  );
  if (stopsInServiceArea.some((ok) => !ok)) {
    const error = new Error(`All stops must be inside ${serviceAreaLabel}.`);
    error.status = 422;
    throw error;
  }

  const maxPassengerCount = getTierMaxPassengerCount(tier.tier_key, tier.tier_name);
  const partySize = parseRequiredPassengerCount(passengerCount, maxPassengerCount);
  if (!partySize) {
    const error = new Error(`Confirm how many people are riding. This ${tier.tier_name} fits up to ${maxPassengerCount}.`);
    error.status = 400;
    throw error;
  }
  if (!paymentMethod) {
    const error = new Error('Choose cash or pay online');
    error.status = 400;
    throw error;
  }

  let authoritativeRoute = null;
  try {
    authoritativeRoute = await fetchCachedDirections({
      origin: pickupPoint,
      destination: dropoffPoint,
      waypoints: normalizedIntermediateStops.map((stop) => stop.coordinate),
      cacheTtlSeconds: 1800,
    });
  } catch (routeError) {
    const error = new Error('Could not calculate the road distance for this trip. Please try again.');
    error.status = 422;
    error.cause = routeError;
    throw error;
  }

  const distanceKm = Number(authoritativeRoute?.distanceKm || 0);
  const durationMinutes = Number(authoritativeRoute?.durationMinutes || 0);
  if (distanceKm <= 0 || !Number.isFinite(distanceKm)) {
    console.warn('[admin.dispatch] invalid directions result', {
      countryCode: normalizedCountryCode,
      pickupPoint,
      dropoffPoint,
      route: authoritativeRoute,
    });
    const error = new Error('Could not calculate the road distance for this trip. Please try again.');
    error.status = 422;
    throw error;
  }

  const estimatedAmount = calculateTierFarePreview(tier, distanceKm);
  return {
    pickupPoint,
    dropoffPoint,
    pickupLabel: String(pickupLabel).trim(),
    dropoffLabel: String(dropoffLabel).trim(),
    normalizedIntermediateStops,
    tier,
    partySize,
    paymentMethod,
    authoritativeRoute,
    distanceKm,
    durationMinutes,
    estimatedAmount,
    countryCode: normalizedCountryCode,
    currencyCode: tier.currency_code || currencyForCountry(normalizedCountryCode),
  };
}

export async function quoteDispatchRide(payload) {
  const quote = await buildDispatchQuote(payload);
  return {
    pickupLabel: quote.pickupLabel,
    dropoffLabel: quote.dropoffLabel,
    distanceKm: quote.distanceKm,
    durationMinutes: quote.durationMinutes,
    estimatedAmount: quote.estimatedAmount,
    tierKey: quote.tier.tier_key,
    tierName: quote.tier.tier_name,
    surgeMultiplier: Number(quote.tier.surge_multiplier || 1),
    surgeName: quote.tier.surge_name || null,
    passengerCount: quote.partySize,
    paymentMethod: quote.paymentMethod,
    countryCode: quote.countryCode,
    currencyCode: quote.currencyCode,
  };
}

async function insertDispatchedRide({
  publicId,
  passengerUserId,
  passengerName,
  passengerPhone,
  quote,
  adminUserId,
  bookingSource = 'admin_dispatch',
}) {
  const values = [
    publicId,
    passengerUserId,
    passengerName,
    passengerPhone,
    quote.countryCode,
    quote.currencyCode,
    quote.partySize,
    quote.tier.tier_key,
    quote.tier.tier_name,
    quote.pickupLabel,
    quote.pickupPoint.latitude,
    quote.pickupPoint.longitude,
    quote.dropoffLabel,
    quote.dropoffPoint.latitude,
    quote.dropoffPoint.longitude,
    stringifyIntermediateStops(quote.normalizedIntermediateStops),
    0,
    String(quote.authoritativeRoute?.polyline || '').trim() || null,
    quote.distanceKm,
    quote.durationMinutes,
    quote.distanceKm,
    quote.durationMinutes,
    quote.estimatedAmount,
    quote.estimatedAmount,
    0,
    quote.estimatedAmount,
    0,
    quote.paymentMethod,
    bookingSource,
    adminUserId || null,
  ];

  try {
    return await query(
      `INSERT INTO ride_requests (
        public_id,
        passenger_user_id,
        passenger_name,
        passenger_phone,
        country_code,
        currency_code,
        passenger_count,
        requested_tier_key,
        requested_tier_name,
        pickup_label,
        pickup_lat,
        pickup_lng,
        dropoff_label,
        dropoff_lat,
        dropoff_lng,
        intermediate_stops_json,
        current_stop_index,
        route_polyline,
        route_distance_km,
        route_duration_minutes,
        estimated_distance_km,
        estimated_minutes,
        estimated_amount,
        original_estimated_amount,
        discount_amount,
        final_estimated_amount,
        driver_reimbursement_amount,
        payment_method,
        booking_source,
        dispatched_by_admin_id,
        status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested')`,
      values
    );
  } catch (error) {
    if (!String(error?.message || error?.sqlMessage || '').includes('booking_source')) {
      throw error;
    }
    return query(
      `INSERT INTO ride_requests (
        public_id,
        passenger_user_id,
        passenger_name,
        passenger_phone,
        country_code,
        currency_code,
        passenger_count,
        requested_tier_key,
        requested_tier_name,
        pickup_label,
        pickup_lat,
        pickup_lng,
        dropoff_label,
        dropoff_lat,
        dropoff_lng,
        intermediate_stops_json,
        current_stop_index,
        route_polyline,
        route_distance_km,
        route_duration_minutes,
        estimated_distance_km,
        estimated_minutes,
        estimated_amount,
        original_estimated_amount,
        discount_amount,
        final_estimated_amount,
        driver_reimbursement_amount,
        payment_method,
        status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested')`,
      values.slice(0, -2)
    );
  }
}

export async function createDispatchRide({
  quotedAmount,
  passengerName,
  passengerPhone,
  pickupCoordinate,
  dropoffCoordinate,
  pickupLabel,
  dropoffLabel,
  intermediateStops,
  selectedTierKey,
  passengerCount,
  paymentMethod,
  adminUserId,
  bookingSource = 'admin_dispatch',
  passengerUserId: passengerUserIdOverride = null,
  countryCode = null,
}) {
  const normalizedCountryCode = normalizeCountryCode(
    countryCode || (String(passengerPhone || '').replace(/\D/g, '').startsWith('27') ? 'ZA' : 'ZW')
  );
  const phone = normalizePhoneNumber(passengerPhone, normalizedCountryCode);
  if (!phone.ok) {
    const error = new Error(phone.error);
    error.status = 400;
    throw error;
  }

  const name = String(passengerName || '').trim();
  if (!name) {
    const error = new Error('Enter the passenger\'s name so the driver knows who to pick up.');
    error.status = 400;
    throw error;
  }

  const quote = await buildDispatchQuote({
    pickupCoordinate,
    dropoffCoordinate,
    pickupLabel,
    dropoffLabel,
    intermediateStops,
    selectedTierKey,
    passengerCount,
    paymentMethod,
    countryCode: normalizedCountryCode,
  });

  if (quotedAmount != null && Number(quotedAmount) !== quote.estimatedAmount) {
    const error = new Error('The fare changed. Review the new quote before confirming.');
    error.status = 422;
    error.code = 'FARE_CHANGED';
    throw error;
  }
  const publicId = createPublicRideId();
  const passengerUserId = passengerUserIdOverride || `dispatch:${crypto.randomUUID()}`;
  const result = await insertDispatchedRide({
    publicId,
    passengerUserId,
    passengerName: name,
    passengerPhone: phone.localPhone,
    quote,
    adminUserId,
    bookingSource,
  });
  const rideRequestId = result.insertId;

  const nearbyDriversBase = await loadEligibleDriversForRide({
    pickupPoint: quote.pickupPoint,
    estimatedAmount: quote.estimatedAmount,
    tierKey: quote.tier.tier_key,
    countryCode: normalizedCountryCode,
  });
  const nearbyDrivers = nearbyDriversBase.map((driver) => ({
    ...driver,
    amount: quote.estimatedAmount,
    profileImageUrl: null,
  }));

  await createPendingDriverOffers(rideRequestId, nearbyDrivers, { pickupPoint: quote.pickupPoint });

  nearbyDrivers.forEach((driver) => {
    emitRideRequestToDriver(driver.id, {
      rideRequestId,
      publicId,
      passengerUserId,
      passengerName: name,
      passengerPhone: phone.localPhone,
      pickupLabel: quote.pickupLabel,
      dropoffLabel: quote.dropoffLabel,
      requestedTierKey: quote.tier.tier_key,
      requestedTierName: quote.tier.tier_name,
      passengerCount: quote.partySize,
      paymentMethod: quote.paymentMethod,
    });
  });

  setImmediate(() => {
    notifyDriversAboutRideRequest({
      drivers: nearbyDrivers,
      passengerName: name,
      pickupLabel: quote.pickupLabel,
      dropoffLabel: quote.dropoffLabel,
      intermediateStops: quote.normalizedIntermediateStops,
      rideRequestId,
      publicId,
      tierName: quote.tier.tier_name,
      passengerCount: quote.partySize,
    }).catch((error) => {
      console.error('[admin.dispatch] background notify failed', {
        rideRequestId,
        message: error?.message || String(error),
      });
    });
  });

  return {
    rideRequest: {
      id: rideRequestId,
      publicId,
      status: 'requested',
      bookingSource,
      passengerName: name,
      passengerPhone: phone.localPhone,
      pickupLabel: quote.pickupLabel,
      dropoffLabel: quote.dropoffLabel,
      estimatedDistanceKm: quote.distanceKm,
      estimatedMinutes: quote.durationMinutes,
      estimatedAmount: quote.estimatedAmount,
      requestedTierKey: quote.tier.tier_key,
      requestedTierName: quote.tier.tier_name,
      passengerCount: quote.partySize,
      paymentMethod: quote.paymentMethod,
      countryCode: quote.countryCode,
      currencyCode: quote.currencyCode,
      nearbyDriverCount: nearbyDrivers.length,
    },
  };
}
