import crypto from 'crypto';
import { Router } from 'express';
import { query } from '../db/connection.js';
import { requireAuth } from '../middleware/auth.js';
import { getUserById, normalizeRole, toAppUser } from '../lib/users.js';
import { normalizePaymentMethod, receiptPaymentMethodLabel } from '../lib/payment-method.js';
import { fetchCachedDirections } from '../lib/maps-directions.js';
import { getServiceAreaForCoordinateFromDb, getServiceAreaLabel } from '../lib/service-area.js';
import { writeRideReceiptPdf } from '../lib/ride-receipt-pdf.js';
import { sendExpoPushNotifications, sendFcmNotifications, sendFcmNotificationsDetailed } from '../lib/push.js';
import { findBestAutoDiscountForRide, syncDiscountRedemptionForRide, validateDiscountForRide } from '../lib/ride-discounts.js';
import { normalizeRatingTags } from '../lib/ride-rating-tags.js';
import { buildRideStopsPayload, sanitizeIntermediateStops, stringifyIntermediateStops } from '../lib/ride-stops.js';
import {
  formatPassengerCountLabel,
  getTierMaxPassengerCount,
  parseRequiredPassengerCount,
} from '../lib/ride-passenger-count.js';
import {
  emitRideRequestRemovedFromDriver,
  emitRideChatMessageToUser,
  emitRideRequestToDriver,
  emitRideStatusToDriver,
  emitRideStatusToPassenger,
  emitTripRatingToDriver,
  emitToUser,
} from '../lib/realtime.js';
import { loadDriversViewingSnapshot } from '../lib/ride-driver-responses.js';
import {
  DRIVER_ACCEPT_OFFER_TTL_SECONDS,
  DRIVER_REQUEST_REOFFER_DELAY_SECONDS,
  refreshOpenRideOffers,
} from '../lib/ride-offer-expiry.js';
import {
  assignSafetyPinIfNeeded,
  buildPassengerSafetyPinPayload,
} from '../lib/ride-safety-pin.js';
import {
  applyRatingAutomationAfterDriverRated,
} from '../lib/rating-performance.js';
import { assertUserCanPerform, restrictionErrorResponse } from '../lib/account-restrictions.js';
import {
  getDriverPushTokensByUserIds,
  upsertDriverPushTokens,
} from '../lib/driver-push-tokens.js';
import { getDriverWalletSummariesByUserIds } from '../lib/driver-wallet.js';
import { attachActiveSurgeToTier } from '../lib/surge-pricing.js';
import { getDriverApproachEstimate } from '../lib/driver-approach-estimate.js';

const router = Router();
const PASSENGER_FARE_EDITING_ENABLED = false;
const FALLBACK_ROAD_DISTANCE_FACTOR = 1.3;
const FALLBACK_CITY_SPEED_KMH = 25;

function toRadians(value) {
  return (value * Math.PI) / 180;
}

function toMapCoordinate(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function calculateDistanceKm(start, end) {
  if (!start || !end) return 0;
  const earthRadiusKm = 6371;
  const dLat = toRadians(end.latitude - start.latitude);
  const dLng = toRadians(end.longitude - start.longitude);
  const lat1 = toRadians(start.latitude);
  const lat2 = toRadians(end.latitude);
  const a = (
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2)
  );
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

function buildRideRouteFallback({ pickupPoint, dropoffPoint, intermediateStops = [], clientDistanceKm, clientDurationMinutes }) {
  const routePoints = [
    pickupPoint,
    ...intermediateStops.map((stop) => stop?.coordinate).filter(Boolean),
    dropoffPoint,
  ];
  let straightLineDistanceKm = 0;
  for (let index = 1; index < routePoints.length; index += 1) {
    straightLineDistanceKm += calculateDistanceKm(routePoints[index - 1], routePoints[index]);
  }

  if (!(straightLineDistanceKm > 0)) return null;

  const minimumRoadDistanceKm = straightLineDistanceKm * FALLBACK_ROAD_DISTANCE_FACTOR;
  const submittedDistanceKm = Number(clientDistanceKm || 0);
  const maximumPlausibleDistanceKm = Math.max(straightLineDistanceKm * 4, straightLineDistanceKm + 5);
  const boundedClientDistanceKm = Number.isFinite(submittedDistanceKm)
    && submittedDistanceKm >= straightLineDistanceKm
    && submittedDistanceKm <= maximumPlausibleDistanceKm
      ? submittedDistanceKm
      : 0;
  const distanceKm = Math.max(minimumRoadDistanceKm, boundedClientDistanceKm);
  const calculatedDurationMinutes = Math.max(1, Math.ceil((distanceKm / FALLBACK_CITY_SPEED_KMH) * 60));
  const submittedDurationMinutes = Number(clientDurationMinutes || 0);
  const durationMinutes = Number.isFinite(submittedDurationMinutes)
    && submittedDurationMinutes >= 1
    && submittedDurationMinutes <= calculatedDurationMinutes * 4
      ? Math.max(calculatedDurationMinutes, Math.ceil(submittedDurationMinutes))
      : calculatedDurationMinutes;

  return {
    distanceKm: Number(distanceKm.toFixed(3)),
    durationMinutes,
    fallback: true,
    source: boundedClientDistanceKm > 0 ? 'bounded_client_route' : 'server_geometry',
  };
}

export function createPublicRideId() {
  return `TR-${crypto.randomInt(100000, 999999)}`;
}

const ACTIVE_RIDE_STATUSES = ['driver_assigned', 'driver_arrived', 'in_progress'];
const STALE_ACTIVE_RIDE_TTL_MINUTES = 20;
const DRIVER_TRACKING_STALE_AFTER_SECONDS = Math.max(
  30,
  Number(process.env.DRIVER_TRACKING_STALE_AFTER_SECONDS || 45) || 45
);
const DRIVER_TRACKING_ALERT_THROTTLE_MS = Math.max(
  60 * 1000,
  Number(process.env.DRIVER_TRACKING_ALERT_THROTTLE_MS || 3 * 60 * 1000) || 3 * 60 * 1000
);
const driverTrackingAlertedAt = new Map();
const DRIVER_REQUEST_RADIUS_KM = Math.max(
  1,
  Number(process.env.DRIVER_REQUEST_RADIUS_KM || 20) || 20
);

async function notifyDriverTrackingStale({ driverUserId, rideRequestId, locationAgeSeconds }) {
  const normalizedDriverUserId = String(driverUserId || '').trim();
  if (!normalizedDriverUserId || !rideRequestId) return;

  const alertKey = `${normalizedDriverUserId}:${rideRequestId}`;
  const now = Date.now();
  if (now - Number(driverTrackingAlertedAt.get(alertKey) || 0) < DRIVER_TRACKING_ALERT_THROTTLE_MS) return;
  driverTrackingAlertedAt.set(alertKey, now);

  emitRideStatusToDriver(normalizedDriverUserId, {
    rideRequestId,
    trackingLocationStale: true,
    driverLocationAgeSeconds: locationAgeSeconds,
  });

  try {
    const tokenCache = await getDriverPushTokensByUserIds([normalizedDriverUserId]);
    let expoPushToken = tokenCache.get(normalizedDriverUserId)?.expoPushToken || null;
    let fcmToken = tokenCache.get(normalizedDriverUserId)?.fcmToken || null;
    if (!expoPushToken && !fcmToken) {
      const driverUser = await getUserById(normalizedDriverUserId);
      expoPushToken = String(driverUser?.privateMetadata?.pushToken || '').trim() || null;
      fcmToken = String(driverUser?.privateMetadata?.fcmToken || '').trim() || null;
    }

    const pushPayload = {
      title: 'Passenger cannot see your location',
      body: 'Open Trust Express and keep location enabled so your passenger can track your arrival.',
      data: {
        type: 'driver_tracking_stale',
        rideRequestId: String(rideRequestId),
      },
    };
    if (fcmToken) {
      await sendFcmNotifications({
        to: fcmToken,
        ...pushPayload,
        android: {
          collapseKey: `tracking-${rideRequestId}`,
          channelId: 'default',
          notification: { tag: `tracking-${rideRequestId}` },
        },
      });
    } else if (expoPushToken) {
      await sendExpoPushNotifications({ to: expoPushToken, ...pushPayload });
    }
    console.warn('[ride.tracking] stale driver location alert', {
      rideRequestId,
      driverUserId: normalizedDriverUserId,
      locationAgeSeconds,
      notificationSent: Boolean(fcmToken || expoPushToken),
    });
  } catch (error) {
    console.error('[ride.tracking] stale driver alert failed', {
      rideRequestId,
      driverUserId: normalizedDriverUserId,
      message: error?.message || String(error),
    });
  }
}
const MAX_DRIVER_OFFERS = 500;
const DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM = 8;
const DRIVER_OFFER_AUDIT_ROUTE_CONCURRENCY = 6;
/** Drivers whose app polled or sent location within this window count as "app open". */
const DRIVER_ACTIVE_SEEN_SECONDS = 180;
/** While nobody has accepted, offer the ride to drivers who come online or move into range later. */
const RIDE_OFFER_EXPANSION_INTERVAL_MS = 10 * 1000;
const RIDE_OFFER_WAVE_MIN_GAP_SECONDS = 15;
const RIDE_OFFER_WAVE_BATCH_SIZE = MAX_DRIVER_OFFERS;
const RIDE_OFFER_MAX_TOTAL_DRIVERS = MAX_DRIVER_OFFERS;
const RIDE_OFFER_EXPANSION_WINDOW_MINUTES = 15;
const RIDE_OFFER_RADIUS_STEPS = [
  { afterSeconds: 0, radiusKm: DRIVER_REQUEST_RADIUS_KM },
];
const DRIVER_LIVE_LOCATION_FRESH_SECONDS = Number(process.env.DRIVER_LIVE_LOCATION_FRESH_SECONDS || 45);
const DRIVER_AUTO_ARRIVED_DISTANCE_KM = Number(process.env.DRIVER_AUTO_ARRIVED_DISTANCE_KM || 0.15);
const LOST_ITEM_MAX_LENGTH = 2000;
const MAX_RIDE_TIP_AMOUNT = 200;
const PANIC_ALERT_MESSAGE_MAX_LENGTH = 500;

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean);
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return [];
  }
}

function buildRidePaymentPayload(ride) {
  const paymentStatus = String(ride?.payment_status || 'unpaid').trim().toLowerCase() || 'unpaid';
  const paymentMethod = String(ride?.payment_method || '').trim().toLowerCase() || null;
  const rideStatus = String(ride?.status || '').trim().toLowerCase();
  const payableStatuses = new Set(['driver_assigned', 'driver_arrived', 'in_progress', 'completed']);
  const isPayable = payableStatuses.has(rideStatus);
  const isRefunded = paymentStatus === 'refunded' || paymentStatus === 'refund_pending' || paymentStatus === 'cancelled';
  const isPaid = !isRefunded && (paymentStatus === 'paid' || Boolean(ride?.paid_at));
  const choseCash = paymentMethod === 'cash';
  const choseOnline = paymentMethod === 'online';
  return {
    paymentStatus,
    paymentProvider: ride?.payment_provider || null,
    paymentReference: ride?.payment_reference || null,
    paymentMethod,
    paidAt: toIsoOrNull(ride?.paid_at),
    canChoosePaymentMethod: isPayable && !isPaid && !isRefunded && !choseCash && !choseOnline,
    canPayCash: isPayable && !isPaid && !isRefunded && !choseCash && !choseOnline,
    canPayWithSmilePay: String(ride?.country_code || 'ZW').toUpperCase() !== 'ZA'
      && isPayable && !isPaid && !isRefunded && !choseCash,
    countryCode: ride?.country_code || 'ZW',
    currencyCode: ride?.currency_code || (ride?.country_code === 'ZA' ? 'ZAR' : 'USD'),
  };
}

function createCaseReference(prefix, rideRequestId) {
  return `${prefix}-${String(rideRequestId || '').padStart(6, '0')}-${crypto.randomInt(100, 999)}`;
}

async function requirePassenger(req, res) {
  const user = await getUserById(req.userId);
  const appUser = toAppUser(user);
  const role = normalizeRole(appUser.role);
  // Allow both passengers and drivers to create and manage ride requests
  // when they are using the consumer (passenger) side of the app.
  if (role !== 'passenger' && role !== 'driver') {
    res.status(403).json({ error: 'Not allowed to perform passenger ride actions' });
    return null;
  }
  return user;
}

export async function loadPassengerTier(selectedTierKey, countryCode = null, pickupPoint = null) {
  const normalizedTierKey = String(selectedTierKey || '').trim().toLowerCase();
  const rows = await query(
    `SELECT
       t.tier_key,
       t.tier_name,
       t.price_per_km,
       t.base_fare,
       t.per_minute_rate,
       t.minimum_fare
       ,r.country_code
       ,r.currency_code
     FROM operating_region_pricing_tiers t
     INNER JOIN operating_regions r ON r.id = t.region_id
     WHERE t.is_active = 1 AND r.is_active = 1
       AND (? IS NULL OR r.country_code = ?)
     ORDER BY
       CASE WHEN LOWER(t.tier_key) = ? THEN 0 ELSE 1 END,
       t.sort_order ASC,
       t.id ASC`,
    [countryCode, countryCode, normalizedTierKey]
  );

  const row = rows[0];
  if (!row) return null;

  return attachActiveSurgeToTier({
    tier_key: row.tier_key,
    tier_name: row.tier_name,
    price_per_km: Number(row.price_per_km || 0),
    base_fare: Number(row.base_fare || 0),
    per_minute_rate: Number(row.per_minute_rate || 0),
    minimum_fare: Number(row.minimum_fare || 0),
    country_code: row.country_code || 'ZW',
    currency_code: row.currency_code || (row.country_code === 'ZA' ? 'ZAR' : 'USD'),
  }, new Date(), pickupPoint);
}

export function calculateTierFare(tier, distanceKm) {
  const baseFare = Number(tier?.base_fare || 0);
  const pricePerKm = Number(tier?.price_per_km || 0);
  const minimumFare = Number(tier?.minimum_fare || 0);
  const surgeMultiplier = Math.max(Number(tier?.surge_multiplier || tier?.surgeMultiplier || 1), 1);
  const standardFare = Math.max(baseFare + (Number(distanceKm || 0) * pricePerKm), minimumFare);
  return Math.ceil(standardFare * surgeMultiplier);
}

function toDriverAverageRating(row) {
  const count = Number(row?.rating_count || 0);
  const rating = Number(row?.avg_rating);
  if (!(count > 0) || !Number.isFinite(rating)) return null;
  return Math.round(rating * 1000) / 1000;
}

function mapDriverAvailability(row, pickupCoordinate) {
  const coordinate = toMapCoordinate(row.current_lat, row.current_lng);
  const hasCoordinate = Boolean(coordinate);
  const driverDistanceKm = hasCoordinate ? calculateDistanceKm(pickupCoordinate, coordinate) : null;
  const plate = String(row.number_plate || 'Unknown plate').trim().toUpperCase() || 'Unknown plate';
  // Prefer the dedicated front photo so passengers never see a rear-only fallback first.
  const carImage = row.car_photo_front_url || row.car_photo_url || null;
  return {
    id: row.driver_user_id,
    tierName: row.vehicle_tier_name,
    carName: [row.vehicle_make, row.vehicle_model].filter(Boolean).join(' ') || 'Vehicle',
    plate,
    driverName: row.driver_name || 'Driver',
    etaMinutes: hasCoordinate ? Math.max(1, Math.round(driverDistanceKm * 4)) : null,
    driverDistanceKm,
    amount: Number(row.estimated_amount || 0),
    rating: toDriverAverageRating(row),
    ratingCount: Number(row.rating_count || 0),
    trips: Number(row.completed_rides || row.total_rides || 0),
    phoneNumber: row.phone_number || null,
    coordinate,
    tier: {
      tierKey: row.vehicle_tier_key,
      tierName: row.vehicle_tier_name,
    },
    carImage,
    lastSeenAt: row.last_seen_at || null,
    locationUpdatedAt: row.location_updated_at || null,
  };
}

function getLocationAgeSeconds(lastSeenAt) {
  if (!lastSeenAt) return null;
  const seenMs = new Date(lastSeenAt).getTime();
  if (!Number.isFinite(seenMs)) return null;
  return Math.max(0, Math.round((Date.now() - seenMs) / 1000));
}

function getRideLiveTargetCoordinate(ride, pickupCoordinate) {
  if (String(ride?.status || '').toLowerCase() !== 'in_progress') return pickupCoordinate;
  const stops = buildRideStopsPayload(ride);
  const target = stops.currentTargetCoordinate;
  return toMapCoordinate(target?.latitude, target?.longitude)
    || toMapCoordinate(ride?.dropoff_lat, ride?.dropoff_lng)
    || pickupCoordinate;
}

function isFreshDriverLocation(lastSeenAt) {
  const ageSeconds = getLocationAgeSeconds(lastSeenAt);
  return ageSeconds !== null && ageSeconds <= DRIVER_LIVE_LOCATION_FRESH_SECONDS;
}

function mapAcceptedDriverOffer(row, pickupCoordinate, estimatedAmount = 0) {
  const coordinate = toMapCoordinate(row.current_lat, row.current_lng);
  const driverDistanceKm = coordinate ? calculateDistanceKm(pickupCoordinate, coordinate) : null;
  const remainingSeconds = Number.isFinite(Number(row.offer_remaining_seconds))
    ? Math.max(0, Number(row.offer_remaining_seconds))
    : null;
  const respondedAt = row.responded_at ? new Date(row.responded_at).toISOString() : null;
  let offerExpiresAt = null;
  if (respondedAt) {
    const expiresMs = new Date(respondedAt).getTime() + (DRIVER_ACCEPT_OFFER_TTL_SECONDS * 1000);
    offerExpiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null;
  }
  const plate = String(row.number_plate || 'Unknown plate').trim().toUpperCase() || 'Unknown plate';
  const carImage = row.car_photo_front_url || row.car_photo_url || null;
  return {
    id: row.driver_user_id,
    tierName: row.vehicle_tier_name || 'Ride',
    carName: [row.vehicle_make, row.vehicle_model].filter(Boolean).join(' ') || 'Vehicle',
    plate,
    driverName: row.driver_name || 'Driver',
    etaMinutes: coordinate ? Math.max(1, Math.round(driverDistanceKm * 4)) : null,
    driverDistanceKm,
    amount: Number(estimatedAmount || 0),
    rating: toDriverAverageRating(row),
    ratingCount: Number(row.rating_count || 0),
    trips: Number(row.completed_rides || row.total_rides || 0),
    phoneNumber: row.phone_number || null,
    coordinate,
    lastSeenAt: row.last_seen_at || null,
    locationUpdatedAt: row.location_updated_at || null,
    tier: {
      tierKey: row.vehicle_tier_key || null,
      tierName: row.vehicle_tier_name || 'Ride',
    },
    carImage,
    profileImageUrl: row.profile_image_url || null,
    respondedAt,
    offerExpiresAt,
    remainingSeconds,
  };
}

async function mapAcceptedDriverOfferWithRoadEta(row, pickupCoordinate, estimatedAmount = 0) {
  const offer = mapAcceptedDriverOffer(row, pickupCoordinate, estimatedAmount);
  if (!offer.coordinate) return offer;
  const estimate = await getDriverApproachEstimate(offer.coordinate, pickupCoordinate);
  return {
    ...offer,
    etaMinutes: estimate.etaMinutes,
    driverDistanceKm: estimate.distanceKm,
    etaSource: estimate.source,
  };
}

async function loadDriverRideStats(driverUserIds = []) {
  const normalizedIds = Array.from(
    new Set(driverUserIds.map((value) => String(value || '').trim()).filter(Boolean))
  );
  if (normalizedIds.length === 0) return new Map();

  const placeholders = normalizedIds.map(() => '?').join(', ');
  const rows = await query(
    `SELECT
       driver_user_id,
       COUNT(*) AS total_rides,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_rides,
       AVG(CASE WHEN passenger_driver_rating IS NOT NULL THEN passenger_driver_rating END) AS avg_rating,
       COUNT(passenger_driver_rating) AS rating_count
     FROM ride_requests
     WHERE driver_user_id IN (${placeholders})
     GROUP BY driver_user_id`,
    normalizedIds
  );

  return new Map(
    rows.map((row) => [
      row.driver_user_id,
      {
        totalRides: Number(row.total_rides || 0),
        completedRides: Number(row.completed_rides || 0),
        averageRating: row.avg_rating === null || row.avg_rating === undefined ? null : Number(row.avg_rating),
        ratingCount: Number(row.rating_count || 0),
      },
    ])
  );
}

function attachDriverRideStats(row, driverStatsMap) {
  const stats = driverStatsMap.get(row?.driver_user_id) || null;
  return {
    ...row,
    total_rides: stats?.totalRides || 0,
    completed_rides: stats?.completedRides || 0,
    avg_rating: stats?.averageRating ?? null,
    rating_count: stats?.ratingCount || 0,
  };
}

function mapPassengerRideStatus(status) {
  if (status === 'completed') return 'Completed';
  if (status === 'cancelled' || status === 'expired') return 'Cancelled';
  return 'Requested';
}

function mapPassengerTripStage(status) {
  if (status === 'driver_arrived') return 'waiting_at_pickup';
  if (status === 'in_progress') return 'on_trip';
  if (status === 'completed') return 'completed';
  return 'driver_on_the_way';
}

function toIsoOrNull(value) {
  return value ? new Date(value).toISOString() : null;
}

function computeRideExpiresAt() {
  return null;
}

function isOpenRideRequest(status) {
  return status === 'requested' || status === 'driver_found';
}

function mapRideMessage(row) {
  return {
    id: row.id,
    rideRequestId: row.ride_request_id,
    senderUserId: row.sender_user_id,
    recipientUserId: row.recipient_user_id,
    senderRole: row.sender_role,
    message: row.message,
    createdAt: toIsoOrNull(row.created_at),
    readAt: toIsoOrNull(row.read_at),
  };
}

function formatRideReceiptText(ride) {
  const fareAmount = Number(ride.final_estimated_amount || ride.estimated_amount || 0);
  const originalFareAmount = Number(ride.original_estimated_amount || fareAmount);
  const discountAmount = Number(ride.discount_amount || 0);
  const tipAmount = Number(ride.tip_amount || 0);
  const totalAmount = fareAmount + tipAmount;
  const lines = [
    'TrustCars Ride Receipt',
    '----------------------',
    `Receipt #: RCPT-${ride.id}`,
    `Trip ID: ${ride.public_id || ride.id}`,
    `Status: ${mapPassengerRideStatus(ride.status)}`,
    `Requested: ${ride.requested_at ? new Date(ride.requested_at).toISOString() : '-'}`,
    `Completed: ${ride.completed_at ? new Date(ride.completed_at).toISOString() : '-'}`,
    '',
    `Passenger: ${ride.passenger_name || 'Passenger'}`,
    `Driver: ${ride.driver_name || 'N/A'}`,
    `Pickup: ${ride.pickup_label || '-'}`,
    ...buildRideStopsPayload(ride).intermediateStops.map((stop, index) => `Stop ${index + 1}: ${stop.label}`),
    `Drop-off: ${ride.dropoff_label || '-'}`,
    '',
    `Tier: ${ride.requested_tier_name || 'Ride'}`,
    `Payment: ${receiptPaymentMethodLabel(ride.payment_method || ride.paymentMethod) || '-'}`,
    `Original Fare: $${originalFareAmount.toFixed(2)}`,
    `Discount: -$${discountAmount.toFixed(2)}`,
    `Fare: $${fareAmount.toFixed(2)}`,
    `Tip: $${tipAmount.toFixed(2)}`,
    `Total: $${totalAmount.toFixed(2)}`,
  ];
  return `${lines.join('\n')}\n`;
}

function buildRideDiscountPayload(ride) {
  const originalEstimatedAmount = Number(ride.original_estimated_amount || ride.originalEstimatedAmount || ride.estimated_amount || 0);
  const discountAmount = Number(ride.discount_amount || ride.discountAmount || 0);
  const finalEstimatedAmount = Number(ride.final_estimated_amount || ride.finalEstimatedAmount || ride.estimated_amount || 0);
  const driverReimbursementAmount = Number(ride.driver_reimbursement_amount || ride.driverReimbursementAmount || 0);
  return {
    originalEstimatedAmount,
    discountAmount,
    finalEstimatedAmount,
    driverReimbursementAmount,
    discountCode: ride.discount_code || ride.discountCode || null,
    discountType: ride.discount_type || ride.discountType || null,
    discountValue: ride.discount_value === null || ride.discount_value === undefined
      ? null
      : Number(ride.discount_value),
    discountAppliedAt: toIsoOrNull(ride.discount_applied_at || ride.discountAppliedAt),
    hasDiscountApplied: discountAmount > 0,
  };
}

export async function getUserProfileImageUrl(userId) {
  if (!userId || String(userId).startsWith('dispatch:')) return null;
  try {
    const user = await getUserById(userId);
    return toAppUser(user)?.image_url || null;
  } catch {
    return null;
  }
}

async function loadAuthorizedRideChat(rideRequestId, userId) {
  if (!rideRequestId || !userId) return null;

  const rows = await query(
    `SELECT
       id,
       passenger_user_id,
       driver_user_id,
       passenger_name,
       driver_name,
       status
     FROM ride_requests
     WHERE id = ?
       AND (passenger_user_id = ? OR driver_user_id = ?)
     LIMIT 1`,
    [rideRequestId, userId, userId]
  );

  const ride = rows[0];
  if (!ride) return null;

  const isPassenger = String(ride.passenger_user_id || '') === String(userId);
  const senderRole = isPassenger ? 'passenger' : 'driver';
  const recipientUserId = isPassenger ? ride.driver_user_id : ride.passenger_user_id;
  const chatTitle = isPassenger ? (ride.driver_name || 'Driver') : (ride.passenger_name || 'Passenger');

  return {
    ride,
    senderRole,
    recipientUserId: recipientUserId || null,
    chatTitle,
  };
}

async function refreshOpenRideRequestState(rideId) {
  if (!rideId) return;
  await refreshOpenRideOffers(rideId);
}

function isDriverRecentlyActive(lastSeenAt) {
  const seenMs = lastSeenAt ? new Date(lastSeenAt).getTime() : NaN;
  if (!Number.isFinite(seenMs)) return false;
  return Date.now() - seenMs <= DRIVER_ACTIVE_SEEN_SECONDS * 1000;
}

export async function loadEligibleDriversForRide({
  pickupPoint,
  estimatedAmount,
  tierKey,
  countryCode = null,
  radiusKm = DRIVER_REQUEST_RADIUS_KM,
  excludeDriverIds = [],
  limit = MAX_DRIVER_OFFERS,
}) {
  const excluded = new Set((excludeDriverIds || []).map((id) => String(id)));
  const availabilityRows = await query(
    `SELECT da.*
     FROM driver_availability da
     LEFT JOIN ride_requests active_ride
       ON BINARY active_ride.driver_user_id = BINARY da.driver_user_id
      AND active_ride.status IN ('driver_assigned', 'driver_arrived', 'in_progress')
     LEFT JOIN hire_bookings active_hire
       ON BINARY active_hire.driver_user_id = BINARY da.driver_user_id
      AND active_hire.status IN ('confirmed', 'driver_arrived', 'in_progress')
     LEFT JOIN driver_identity di
       ON BINARY di.driver_user_id = BINARY da.driver_user_id
     LEFT JOIN users driver_user
       ON BINARY driver_user.clerk_user_id = BINARY da.driver_user_id
     WHERE da.is_online = 1
       AND da.current_lat IS NOT NULL
       AND da.current_lng IS NOT NULL
       AND active_ride.id IS NULL
       AND active_hire.id IS NULL
       AND COALESCE(di.driver_kind, 'standard') <> 'truck'
       AND (? IS NULL OR COALESCE(driver_user.registration_country_code, 'ZW') = ?)
     ORDER BY da.updated_at DESC`,
    [countryCode, countryCode]
  );

  const candidateRows = availabilityRows.filter((row) => !excluded.has(String(row.driver_user_id)));
  const candidateIds = candidateRows.map((row) => row.driver_user_id);

  // Drivers below the wallet minimum get an empty request list, so offering to them wastes a slot.
  let walletById = new Map();
  try {
    walletById = await getDriverWalletSummariesByUserIds(candidateIds);
  } catch (error) {
    console.error('[rides.findDriver] wallet summary lookup failed', error?.message || error);
  }

  const driverStatsMap = await loadDriverRideStats(candidateIds);
  const inRadius = candidateRows
    .filter((row) => walletById.get(row.driver_user_id)?.sufficientBalance !== false)
    .map((row) => mapDriverAvailability(
      attachDriverRideStats({ ...row, estimated_amount: estimatedAmount }, driverStatsMap),
      pickupPoint
    ))
    .filter((item) => item.driverDistanceKm !== null && item.driverDistanceKm <= radiusKm)
    .map((item) => ({ ...item, recentlyActive: isDriverRecentlyActive(item.lastSeenAt) }));

  // Drivers with the app open right now go first; drivers only reachable by push fill the rest.
  const eligibleDrivers = inRadius
    .sort((a, b) => (
      (a.recentlyActive === b.recentlyActive ? 0 : a.recentlyActive ? -1 : 1)
      || a.driverDistanceKm - b.driverDistanceKm
    ))
    .slice(0, limit);

  console.log('[rides.findDriver] eligible drivers', {
    requestedTierKey: String(tierKey || '').trim().toLowerCase(),
    pickupPoint,
    radiusKm,
    totalAvailabilityRows: availabilityRows.length,
    excludedCount: excluded.size,
    inRadiusCount: inRadius.length,
    recentlyActiveInRadius: inRadius.filter((driver) => driver.recentlyActive).length,
    eligibleCount: eligibleDrivers.length,
    eligibleDrivers: eligibleDrivers.map((driver) => ({
      id: driver.id,
      recentlyActive: driver.recentlyActive,
      driverDistanceKm: Number(driver.driverDistanceKm.toFixed(2)),
    })),
  });

  return eligibleDrivers;
}

async function enrichDriverOfferRoadDistances(rideRequestId, pickupPoint, drivers) {
  const normalizedPickup = toMapCoordinate(pickupPoint?.latitude, pickupPoint?.longitude);
  if (!rideRequestId || !normalizedPickup || !Array.isArray(drivers) || !drivers.length) return;

  const routeCandidates = drivers.filter((driver) => (
    driver?.coordinate
    && Number.isFinite(Number(driver?.driverDistanceKm))
    && Number(driver.driverDistanceKm) <= DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM
  ));

  for (let index = 0; index < routeCandidates.length; index += DRIVER_OFFER_AUDIT_ROUTE_CONCURRENCY) {
    const batch = routeCandidates.slice(index, index + DRIVER_OFFER_AUDIT_ROUTE_CONCURRENCY);
    await Promise.allSettled(batch.map(async (driver) => {
      try {
        const route = await fetchCachedDirections({
          origin: driver.coordinate,
          destination: normalizedPickup,
          includeTraffic: false,
          cacheTtlSeconds: 300,
        });
        const roadDistanceKm = Number(route?.distanceKm);
        const roadDurationMinutes = Number(route?.durationMinutes);
        await query(
          `UPDATE ride_request_driver_responses
           SET road_distance_km = ?,
               road_duration_minutes = ?,
               road_distance_source = ?
           WHERE ride_request_id = ? AND driver_user_id = ?`,
          [
            Number.isFinite(roadDistanceKm) ? roadDistanceKm : null,
            Number.isFinite(roadDurationMinutes) ? Math.max(1, Math.round(roadDurationMinutes)) : null,
            route?.fallback === true ? 'fallback' : 'osm',
            rideRequestId,
            driver.id,
          ]
        );
      } catch (error) {
        console.warn('[rides.offerAudit] road distance failed', {
          rideRequestId,
          driverUserId: driver.id,
          message: error?.message || String(error),
        });
      }
    }));
  }

  console.log('[rides.offerAudit] road distances captured', {
    rideRequestId,
    offeredCount: drivers.length,
    routedCount: routeCandidates.length,
    auditRadiusKm: DRIVER_OFFER_AUDIT_ROAD_RADIUS_KM,
  });
}

export async function createPendingDriverOffers(rideRequestId, drivers, { pickupPoint = null } = {}) {
  if (!rideRequestId || !Array.isArray(drivers) || !drivers.length) return;

  const placeholders = drivers.map(() => '(?, ?, \'pending\', CURRENT_TIMESTAMP, 1, ?, ?, ?, ?, ?)').join(', ');
  const params = drivers.flatMap((driver) => [
    rideRequestId,
    driver.id,
    driver.recentlyActive ? 1 : 0,
    driver.lastSeenAt || null,
    driver.coordinate?.latitude ?? null,
    driver.coordinate?.longitude ?? null,
    Number.isFinite(Number(driver.driverDistanceKm)) ? Number(driver.driverDistanceKm) : null,
  ]);
  await query(
    `INSERT INTO ride_request_driver_responses (
       ride_request_id,
       driver_user_id,
       status,
       responded_at,
       online_at_offer,
       recently_active_at_offer,
       last_seen_at_offer,
       driver_lat_at_offer,
       driver_lng_at_offer,
       straight_line_distance_km
     ) VALUES ${placeholders}
     ON DUPLICATE KEY UPDATE
       status = VALUES(status),
       responded_at = VALUES(responded_at),
       online_at_offer = VALUES(online_at_offer),
       recently_active_at_offer = VALUES(recently_active_at_offer),
       last_seen_at_offer = VALUES(last_seen_at_offer),
       driver_lat_at_offer = VALUES(driver_lat_at_offer),
       driver_lng_at_offer = VALUES(driver_lng_at_offer),
       straight_line_distance_km = VALUES(straight_line_distance_km),
       road_distance_km = NULL,
       road_duration_minutes = NULL,
       road_distance_source = NULL`,
    params
  );

  if (pickupPoint) {
    setImmediate(() => {
      enrichDriverOfferRoadDistances(rideRequestId, pickupPoint, drivers).catch((error) => {
        console.error('[rides.offerAudit] enrichment failed', {
          rideRequestId,
          message: error?.message || String(error),
        });
      });
    });
  }
}

function buildDriverRideRequestNotificationBody({ pickupLabel, dropoffLabel, intermediateStops = [], passengerCount } = {}) {
  const stopCount = Array.isArray(intermediateStops) ? intermediateStops.length : 0;
  const peopleLabel = formatPassengerCountLabel(passengerCount);
  const peoplePrefix = peopleLabel ? `${peopleLabel} · ` : '';
  if (stopCount > 0) {
    return `${peoplePrefix}${pickupLabel} via ${stopCount} stop${stopCount === 1 ? '' : 's'} to ${dropoffLabel}`;
  }
  return `${peoplePrefix}${pickupLabel} to ${dropoffLabel}`;
}

export async function notifyDriversAboutRideRequest({ drivers, passengerName, pickupLabel, dropoffLabel, intermediateStops = [], rideRequestId, publicId, tierName, passengerCount }) {
  if (!Array.isArray(drivers) || !drivers.length) return;
  const stopCount = Array.isArray(intermediateStops) ? intermediateStops.length : 0;
  const notificationBody = buildDriverRideRequestNotificationBody({
    pickupLabel,
    dropoffLabel,
    intermediateStops,
    passengerCount,
  });
  const prioritizedDriverIds = new Set(
    drivers
      .filter((driver) => Number(driver?.driverDistanceKm || 0) <= 1.5)
      .map((driver) => String(driver.id))
  );

  const driverIds = drivers.map((driver) => String(driver.id));
  let cachedTokens = new Map();
  try {
    cachedTokens = await getDriverPushTokensByUserIds(driverIds);
  } catch (error) {
    console.error('[rides.findDriver] push token cache read failed', error);
  }

  const destinations = (
    await Promise.all(
      drivers.map(async (driver) => {
        const driverId = String(driver.id);
        const cached = cachedTokens.get(driverId);
        let expoToken = cached?.expoPushToken || null;
        let fcmToken = cached?.fcmToken || null;

        if (!expoToken && !fcmToken) {
          try {
            const driverUser = await getUserById(driver.id);
            expoToken = String(driverUser?.privateMetadata?.pushToken || '').trim() || null;
            fcmToken = String(driverUser?.privateMetadata?.fcmToken || '').trim() || null;
            if (expoToken || fcmToken) {
              upsertDriverPushTokens({
                driverUserId: driverId,
                expoPushToken: expoToken,
                fcmToken,
              }).catch((error) => {
                console.error('[rides.findDriver] push token cache write failed', error);
              });
            }
          } catch {
            expoToken = null;
            fcmToken = null;
          }
        }

        return {
          driverId,
          expoToken,
          fcmToken,
          isPriority: prioritizedDriverIds.has(driverId),
        };
      })
    )
  ).filter((item) => item.expoToken || item.fcmToken);

  // Prefer FCM when both tokens belong to the same device; sending through both
  // transports creates duplicate notifications for one ride request.
  const priorityExpoTokens = destinations.filter((item) => item.isPriority && !item.fcmToken).map((item) => item.expoToken).filter(Boolean);
  const standardExpoTokens = destinations.filter((item) => !item.isPriority && !item.fcmToken).map((item) => item.expoToken).filter(Boolean);
  const priorityFcmTokens = destinations.filter((item) => item.isPriority).map((item) => item.fcmToken).filter(Boolean);
  const standardFcmTokens = destinations.filter((item) => !item.isPriority).map((item) => item.fcmToken).filter(Boolean);

  const sendFcmBatchWithExpoFallback = async (fcmTokens, priorityType) => {
    if (!fcmTokens.length) return;
    const isPriority = priorityType === 'priority';
    const results = await sendFcmNotificationsDetailed(
      fcmTokens.map((token) => ({
        to: token,
        title: 'New ride request',
        body: notificationBody,
        android: {
          channelId: isPriority ? 'ride-requests-nearby-v4' : 'ride-requests-distant-v4',
          collapseKey: 'driver-ride-request',
          notification: {
            sound: isPriority ? 'near_rides' : 'sound2',
            tag: 'driver-ride-request',
            clickAction: 'com.tatenda10.trustexpress.FULL_SCREEN_RIDE_REQUEST',
          },
        },
        data: {
          type: 'driver_new_ride_request',
          rideRequestId: String(rideRequestId),
          publicId: String(publicId || ''),
          passengerName: String(passengerName || ''),
          pickupLabel: String(pickupLabel || ''),
          dropoffLabel: String(dropoffLabel || ''),
          intermediateStopCount: String(stopCount || 0),
          tierName: String(tierName || ''),
          passengerCount: String(passengerCount || ''),
          priorityType,
        },
      }))
    );
    const failedTokens = new Set(
      (Array.isArray(results) ? results : [])
        .filter((result) => !result.success)
        .map((result) => result.token)
    );
    if (!failedTokens.size) return;

    const fallbackExpoTokens = destinations
      .filter((item) => failedTokens.has(item.fcmToken) && item.expoToken)
      .map((item) => item.expoToken);
    if (!fallbackExpoTokens.length) return;

    console.warn('[rides.findDriver] FCM failed; using Expo fallback', {
      rideRequestId,
      priorityType,
      failedFcmCount: failedTokens.size,
      expoFallbackCount: fallbackExpoTokens.length,
    });
    for (let index = 0; index < fallbackExpoTokens.length; index += 90) {
      const batch = fallbackExpoTokens.slice(index, index + 90);
      await sendExpoPushNotifications(batch.map((token) => ({
        to: token,
        title: 'New ride request',
        body: notificationBody,
        sound: isPriority ? 'near_rides.mpeg' : 'sound2.mpeg',
        channelId: isPriority ? 'ride-requests-nearby-v4' : 'ride-requests-distant-v4',
        data: {
          type: 'driver_new_ride_request',
          rideRequestId,
          publicId,
          passengerName,
          pickupLabel,
          dropoffLabel,
          tierName,
          passengerCount: passengerCount ? String(passengerCount) : '',
          priorityType,
        },
      })));
    }
  };

  console.log('[rides.findDriver] push notification targets', {
    rideRequestId,
    driverCount: drivers.length,
    expoTokenCount: priorityExpoTokens.length + standardExpoTokens.length,
    fcmTokenCount: priorityFcmTokens.length + standardFcmTokens.length,
    priorityDriverCount: prioritizedDriverIds.size,
    driverIds: drivers.map((driver) => driver.id),
  });

  if (priorityExpoTokens.length) {
    await sendExpoPushNotifications(
      priorityExpoTokens.map((token) => ({
        to: token,
        title: 'New ride request',
        body: notificationBody,
        sound: 'near_rides.mpeg',
        channelId: 'ride-requests-nearby-v4',
        data: {
          type: 'driver_new_ride_request',
          rideRequestId,
          publicId,
          passengerName,
          pickupLabel,
          dropoffLabel,
          tierName,
          passengerCount: passengerCount ? String(passengerCount) : '',
          priorityType: 'priority',
        },
      }))
    );
  }

  if (standardExpoTokens.length) {
    await sendExpoPushNotifications(
      standardExpoTokens.map((token) => ({
        to: token,
        title: 'New ride request',
        body: notificationBody,
        sound: 'sound2.mpeg',
        channelId: 'ride-requests-distant-v4',
        data: {
          type: 'driver_new_ride_request',
          rideRequestId,
          publicId,
          passengerName,
          pickupLabel,
          dropoffLabel,
          tierName,
          passengerCount: passengerCount ? String(passengerCount) : '',
          priorityType: 'standard',
        },
      }))
    );
  }

  if (priorityFcmTokens.length) {
    await sendFcmBatchWithExpoFallback(priorityFcmTokens, 'priority');
  }

  if (standardFcmTokens.length) {
    await sendFcmBatchWithExpoFallback(standardFcmTokens, 'standard');
  }
}

router.get('/passenger/history', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const requestedPage = Number.parseInt(String(req.query?.page || '1'), 10);
    const requestedLimit = Number.parseInt(String(req.query?.limit || '10'), 10);
    const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 50)
      : 10;
    const offset = (page - 1) * limit;
    const statusFilter = String(req.query?.status || '').toLowerCase();
    const statusClause = {
      completed: `AND status = 'completed'`,
      cancelled: `AND status IN ('cancelled', 'expired')`,
      ongoing: `AND status NOT IN ('completed', 'cancelled', 'expired')`,
    }[statusFilter] || '';

    const [countRow] = await query(
      `SELECT COUNT(*) AS total
       FROM ride_requests
       WHERE passenger_user_id = ? ${statusClause}`,
      [req.userId]
    );
    const total = Number(countRow?.total || 0);

    const rows = await query(
      `SELECT
         id,
         public_id,
         pickup_label,
        pickup_lat,
         pickup_lng,
         dropoff_label,
         dropoff_lat,
         dropoff_lng,
         intermediate_stops_json,
         current_stop_index,
         estimated_amount,
         original_estimated_amount,
         discount_amount,
         final_estimated_amount,
         driver_reimbursement_amount,
         discount_code,
         discount_type,
         discount_value,
         tip_amount,
         payment_status,
         payment_provider,
         payment_reference,
         payment_method,
         paid_at,
         requested_tier_name,
         driver_user_id,
         driver_name,
         status,
         passenger_driver_rating,
         passenger_driver_review,
         passenger_driver_feedback_tags,
         passenger_driver_rated_at,
         driver_passenger_rating,
         driver_passenger_review,
         driver_passenger_feedback_tags,
         driver_passenger_rated_at,
         requested_at,
        completed_at,
        cancelled_at,
        estimated_minutes,
        estimated_distance_km
       FROM ride_requests
       WHERE passenger_user_id = ? ${statusClause}
       ORDER BY requested_at DESC, id DESC
       LIMIT ${limit} OFFSET ${offset}`,
      [req.userId]
    );

    return res.json({
      rides: rows.map((row) => ({
        ...buildRideDiscountPayload(row),
        ...buildRideStopsPayload(row),
        ...buildRidePaymentPayload(row),
        id: row.id,
        publicId: row.public_id,
        pickupLabel: row.pickup_label,
        pickupCoordinate: {
          latitude: Number(row.pickup_lat),
          longitude: Number(row.pickup_lng),
        },
        dropoffLabel: row.dropoff_label,
        dropoffCoordinate: {
          latitude: Number(row.dropoff_lat),
          longitude: Number(row.dropoff_lng),
        },
        estimatedAmount: Number(row.final_estimated_amount || row.estimated_amount || 0),
        tipAmount: Number(row.tip_amount || 0),
        totalAmount: Number(row.final_estimated_amount || row.estimated_amount || 0) + Number(row.tip_amount || 0),
        tierName: row.requested_tier_name,
        driverName: row.driver_name || null,
        status: mapPassengerRideStatus(row.status),
        rawStatus: row.status,
        passengerDriverRating: row.passenger_driver_rating === null ? null : Number(row.passenger_driver_rating),
        passengerDriverReview: row.passenger_driver_review || '',
        passengerDriverFeedbackTags: parseJsonArray(row.passenger_driver_feedback_tags),
        passengerDriverRatedAt: row.passenger_driver_rated_at || null,
        driverPassengerRating: row.driver_passenger_rating === null ? null : Number(row.driver_passenger_rating),
        driverPassengerReview: row.driver_passenger_review || '',
        driverPassengerFeedbackTags: parseJsonArray(row.driver_passenger_feedback_tags),
        driverPassengerRatedAt: row.driver_passenger_rated_at || null,
        canRateDriver: row.status === 'completed' && !!row.driver_user_id && row.passenger_driver_rating === null,
        canTipDriver: row.status === 'completed' && !!row.driver_user_id && Number(row.tip_amount || 0) <= 0 && String(row.payment_status || '').toLowerCase() !== 'paid',
        requestedAt: row.requested_at,
        completedAt: row.completed_at,
        cancelledAt: row.cancelled_at,
        estimatedMinutes: Number(row.estimated_minutes || 0),
        estimatedDistanceKm: Number(row.estimated_distance_km || 0),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasNextPage: offset + rows.length < total,
        hasPreviousPage: page > 1,
      },
    });
  } catch (err) {
    console.error('GET /api/rides/passenger/history', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/passenger/validate-discount', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const discountCode = String(req.body?.discountCode || '').trim();
    const autoApply = req.body?.autoApply === true;
    const selectedTier = req.body?.selectedTier || {};
    const originalFareAmount = Number(req.body?.originalFareAmount || 0);
    if (!discountCode && !autoApply) {
      return res.status(400).json({ error: 'Discount code is required' });
    }
    if (!Number.isFinite(originalFareAmount) || originalFareAmount <= 0) {
      return res.status(400).json({ error: 'Original fare amount must be greater than zero' });
    }

    const validatedDiscount = discountCode
      ? await validateDiscountForRide({
          passengerUserId: req.userId,
          discountCode,
          originalFareAmount,
          selectedTierKey: selectedTier?.tierKey || null,
        })
      : await findBestAutoDiscountForRide({
          passengerUserId: req.userId,
          originalFareAmount,
          selectedTierKey: selectedTier?.tierKey || null,
        });

    return res.json({
      discount: validatedDiscount,
    });
  } catch (err) {
    if (Number(err?.status || 0) >= 400 && Number(err?.status || 0) < 500) {
      return res.status(err.status).json({ error: err.message || 'Discount code is invalid' });
    }
    console.error('POST /api/rides/passenger/validate-discount', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/passenger/find-driver', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    try {
      await assertUserCanPerform({
        userId: req.userId,
        user,
        role: 'passenger',
        scope: 'request_rides',
      });
    } catch (restrictionError) {
      return res.status(restrictionError?.status || 403).json(restrictionErrorResponse(restrictionError));
    }

    const [existingOpenRide] = await query(
      `SELECT id, public_id, status
       FROM ride_requests
       WHERE passenger_user_id = ?
         AND status IN ('requested', 'driver_found', 'driver_assigned', 'driver_arrived', 'in_progress')
       ORDER BY COALESCE(started_at, arrived_at, assigned_at, requested_at) DESC, id DESC
       LIMIT 1`,
      [req.userId]
    );
    if (existingOpenRide) {
      return res.status(409).json({
        error: 'You already have an active ride request. Complete or cancel it before requesting another ride.',
        activeRideRequest: {
          id: existingOpenRide.id,
          publicId: existingOpenRide.public_id,
          status: existingOpenRide.status,
        },
      });
    }

    const {
      pickupCoordinate,
      dropoffCoordinate,
      intermediateStops = [],
      pickupLabel,
      dropoffLabel,
      routePolyline,
      routeDistanceKm,
      routeDurationMinutes,
      selectedTier,
      discountCode = '',
      passengerCount,
      paymentMethod: paymentMethodRaw,
    } = req.body || {};
    const paymentMethod = normalizePaymentMethod(paymentMethodRaw);

    const pickupLat = Number(pickupCoordinate?.latitude);
    const pickupLng = Number(pickupCoordinate?.longitude);
    const dropoffLat = Number(dropoffCoordinate?.latitude);
    const dropoffLng = Number(dropoffCoordinate?.longitude);
    const normalizedIntermediateStops = sanitizeIntermediateStops(intermediateStops);
    const [passengerMarket] = await query(
      'SELECT registration_country_code FROM users WHERE clerk_user_id = ? LIMIT 1',
      [req.userId]
    );
    const passengerCountryCode = passengerMarket?.registration_country_code === 'ZA' ? 'ZA' : 'ZW';
    const tier = await loadPassengerTier(selectedTier?.tierKey, passengerCountryCode, { latitude: pickupLat, longitude: pickupLng });

    if (!pickupLabel || !dropoffLabel || !tier) {
      return res.status(400).json({ error: 'pickup, drop-off, and pricing configuration are required' });
    }
    const maxPassengerCount = getTierMaxPassengerCount(tier.tier_key, tier.tier_name);
    const partySize = parseRequiredPassengerCount(passengerCount, maxPassengerCount);
    if (!partySize) {
      return res.status(400).json({
        error: `Confirm how many people are riding. This ${tier.tier_name} fits up to ${maxPassengerCount}.`,
      });
    }
    if (!paymentMethod) {
      return res.status(400).json({ error: 'Choose cash or pay online' });
    }
    if (![pickupLat, pickupLng, dropoffLat, dropoffLng].every(Number.isFinite)) {
      return res.status(400).json({ error: 'Valid pickup and drop-off coordinates are required' });
    }

    const pickupPoint = { latitude: pickupLat, longitude: pickupLng };
    const dropoffPoint = { latitude: dropoffLat, longitude: dropoffLng };
    const pickupServiceArea = await getServiceAreaForCoordinateFromDb(pickupPoint);
    const dropoffServiceArea = await getServiceAreaForCoordinateFromDb(dropoffPoint);
    const serviceAreaLabel = await getServiceAreaLabel();
    if (!pickupServiceArea || !dropoffServiceArea
      || pickupServiceArea.countryCode !== passengerCountryCode
      || dropoffServiceArea.countryCode !== passengerCountryCode) {
      return res.status(422).json({
        error: `Trust Express currently supports rides within ${serviceAreaLabel}. Please choose pickup and drop-off points in a supported city.`,
      });
    }
    const stopsInServiceArea = await Promise.all(
      normalizedIntermediateStops.map(async (stop) => {
        const area = await getServiceAreaForCoordinateFromDb(stop.coordinate);
        return area?.countryCode === passengerCountryCode;
      })
    );
    if (stopsInServiceArea.some((ok) => !ok)) {
      return res.status(422).json({
        error: `All stops must be inside ${serviceAreaLabel}.`,
      });
    }

    const fallbackRoute = buildRideRouteFallback({
      pickupPoint,
      dropoffPoint,
      intermediateStops: normalizedIntermediateStops,
      clientDistanceKm: routeDistanceKm,
      clientDurationMinutes: routeDurationMinutes,
    });
    let authoritativeRoute = null;
    try {
      authoritativeRoute = await fetchCachedDirections({
        origin: pickupPoint,
        destination: dropoffPoint,
        waypoints: normalizedIntermediateStops.map((stop) => stop.coordinate),
        cacheTtlSeconds: 1800,
      });
    } catch (routeError) {
      console.warn('[rides.findDriver] road distance provider failed; using fallback', {
        status: routeError?.status,
        message: routeError?.message,
        fallbackRoute,
      });
      authoritativeRoute = fallbackRoute;
    }

    if (authoritativeRoute?.fallback && fallbackRoute) {
      authoritativeRoute = {
        ...authoritativeRoute,
        distanceKm: Math.max(Number(authoritativeRoute.distanceKm || 0), fallbackRoute.distanceKm),
        durationMinutes: Math.max(Number(authoritativeRoute.durationMinutes || 0), fallbackRoute.durationMinutes),
        source: fallbackRoute.source,
      };
    }

    const authoritativeDistanceKm = Number(authoritativeRoute?.distanceKm || 0);
    const authoritativeMinutes = Number(authoritativeRoute?.durationMinutes || 0);
    if (authoritativeDistanceKm <= 0 || !Number.isFinite(authoritativeDistanceKm)) {
      return res.status(422).json({
        error: 'Could not calculate the road distance for this trip. Please try again.',
      });
    }
    const authoritativeAmount = calculateTierFare(tier, authoritativeDistanceKm);
    if (tier.surge_name === 'Rainy weather (automatic)'
      && Number(selectedTier?.surgeMultiplier || 1) < Number(tier.surge_multiplier)) {
      return res.status(422).json({
        error: 'Rain pricing has changed. Go back and choose your ride again to review the updated fare.',
        code: 'RAIN_PRICE_CHANGED',
      });
    }
    const validatedDiscount = discountCode
      ? await validateDiscountForRide({
          passengerUserId: req.userId,
          discountCode,
          originalFareAmount: authoritativeAmount,
          selectedTierKey: tier.tier_key,
        })
      : await findBestAutoDiscountForRide({
          passengerUserId: req.userId,
          originalFareAmount: authoritativeAmount,
          selectedTierKey: tier.tier_key,
        });
    const discountAmount = Number(validatedDiscount?.discountAmount || 0);
    const finalEstimatedAmount = Number(validatedDiscount?.finalFareAmount || authoritativeAmount);
    const driverReimbursementAmount = Number(validatedDiscount?.driverReimbursementAmount || 0);
    const passenger = toAppUser(user);
    const passengerFullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
    const passengerName = passengerFullName || 'Passenger';
    const passengerPhoneForDrivers = user?.privateMetadata?.phoneVisibleToDrivers === true
      && !!user?.privateMetadata?.phoneVerifiedAt
      ? passenger.phone_number
      : null;
    const publicId = createPublicRideId();

    const result = await query(
      `INSERT INTO ride_requests (
        public_id,
        passenger_user_id,
        passenger_name,
        passenger_phone,
        passenger_count,
        country_code,
        currency_code,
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
        discount_code_id,
        discount_code,
        discount_type,
        discount_value,
        discount_applied_at,
        payment_method,
        status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested')`,
      [
        publicId,
        req.userId,
        passengerName,
        passengerPhoneForDrivers,
        partySize,
        passengerCountryCode,
        tier.currency_code,
        tier.tier_key,
        tier.tier_name,
        String(pickupLabel).trim(),
        pickupLat,
        pickupLng,
        String(dropoffLabel).trim(),
        dropoffLat,
        dropoffLng,
        stringifyIntermediateStops(normalizedIntermediateStops),
        0,
        String(authoritativeRoute?.polyline || routePolyline || '').trim() || null,
        authoritativeDistanceKm,
        authoritativeMinutes,
        authoritativeDistanceKm,
        authoritativeMinutes,
        finalEstimatedAmount,
        authoritativeAmount,
        discountAmount,
        finalEstimatedAmount,
        driverReimbursementAmount,
        validatedDiscount?.id || null,
        validatedDiscount?.code || null,
        validatedDiscount?.discountType || null,
        validatedDiscount?.discountValue ?? null,
        validatedDiscount ? new Date() : null,
        paymentMethod,
      ]
    );

    const rideRequestId = result.insertId;

    if (validatedDiscount) {
      await syncDiscountRedemptionForRide({
        rideRequestId,
        discount: validatedDiscount,
        passengerUserId: req.userId,
      });
    }

    const nearbyDriversBase = await loadEligibleDriversForRide({
      pickupPoint,
      estimatedAmount: authoritativeAmount,
      tierKey: tier.tier_key,
      countryCode: passengerCountryCode,
    });
    // Skip Clerk profile-image lookups on the critical path; waiting UI does not need them.
    const nearbyDrivers = nearbyDriversBase.map((driver) => ({
      ...driver,
      amount: finalEstimatedAmount,
      profileImageUrl: null,
    }));

    console.log('[rides.findDriver] request created', {
      rideRequestId,
      publicId,
      passengerUserId: req.userId,
      requestedTierKey: tier.tier_key,
      requestedTierName: tier.tier_name,
      pickupPoint,
      dropoffPoint,
      intermediateStops: normalizedIntermediateStops,
      routeDistanceKm: authoritativeDistanceKm,
      routeDurationMinutes: authoritativeMinutes,
      originalEstimatedAmount: authoritativeAmount,
      discountAmount,
      finalEstimatedAmount,
      routeCacheHit: authoritativeRoute?.cacheHit === true,
      routeFallback: authoritativeRoute?.fallback === true,
      routeSource: authoritativeRoute?.source || 'directions_provider',
      nearbyDriverIds: nearbyDrivers.map((driver) => driver.id),
    });

    await createPendingDriverOffers(rideRequestId, nearbyDrivers, { pickupPoint });

    const requestedAt = new Date().toISOString();
    const driverEmitStartedAt = new Date().toISOString();
    nearbyDrivers.forEach((driver) => {
      emitRideRequestToDriver(driver.id, {
        rideRequestId,
        publicId,
        passengerUserId: req.userId,
        passengerName,
        pickupLabel: String(pickupLabel).trim(),
        dropoffLabel: String(dropoffLabel).trim(),
        requestedTierKey: tier.tier_key,
        requestedTierName: tier.tier_name,
        passengerCount: partySize,
        paymentMethod,
        requestedAt,
        emittedAt: driverEmitStartedAt,
      });
    });
    console.log('[rides.findDriver] realtime offers emitted', {
      rideRequestId,
      requestedAt,
      emittedAt: driverEmitStartedAt,
      emittedDriverIds: nearbyDrivers.map((driver) => driver.id),
      emittedCount: nearbyDrivers.length,
    });

    // Push notifications are slow (Clerk/Expo/FCM). Do not block the passenger response.
    setImmediate(() => {
      notifyDriversAboutRideRequest({
        drivers: nearbyDrivers,
        passengerName,
        pickupLabel: String(pickupLabel).trim(),
        dropoffLabel: String(dropoffLabel).trim(),
        intermediateStops: normalizedIntermediateStops,
        rideRequestId,
        publicId,
        tierName: tier.tier_name,
        passengerCount: partySize,
      }).catch((error) => {
        console.error('[rides.findDriver] background notify failed', {
          rideRequestId,
          message: error?.message || String(error),
        });
      });
    });

    console.log('[rides.findDriver] pending offers created', {
      rideRequestId,
      offeredDriverIds: nearbyDrivers.map((driver) => driver.id),
      offeredCount: nearbyDrivers.length,
    });

    return res.status(201).json({
      rideRequest: {
        id: rideRequestId,
        publicId,
        status: 'requested',
        requestedAt,
        expiresAt: null,
        remainingSeconds: null,
        pickupLabel: String(pickupLabel).trim(),
        pickupCoordinate: pickupPoint,
        dropoffLabel: String(dropoffLabel).trim(),
        dropoffCoordinate: dropoffPoint,
        ...buildRideStopsPayload({
          intermediate_stops_json: stringifyIntermediateStops(normalizedIntermediateStops),
          current_stop_index: 0,
          dropoff_label: String(dropoffLabel).trim(),
          dropoff_lat: dropoffLat,
          dropoff_lng: dropoffLng,
        }),
        estimatedDistanceKm: authoritativeDistanceKm,
        estimatedMinutes: authoritativeMinutes,
        estimatedAmount: finalEstimatedAmount,
        countryCode: passengerCountryCode,
        currencyCode: tier.currency_code,
        ...buildRideDiscountPayload({
          original_estimated_amount: authoritativeAmount,
          discount_amount: discountAmount,
          final_estimated_amount: finalEstimatedAmount,
          driver_reimbursement_amount: driverReimbursementAmount,
          discount_code: validatedDiscount?.code || null,
          discount_type: validatedDiscount?.discountType || null,
          discount_value: validatedDiscount?.discountValue ?? null,
          discount_applied_at: validatedDiscount ? new Date() : null,
        }),
        requestedTierKey: tier.tier_key,
        requestedTierName: tier.tier_name,
        passengerCount: partySize,
        paymentMethod,
        visibleDriversPreview: nearbyDrivers.slice(0, 4).map((driver) => ({
          id: driver.id,
          driverName: driver.driverName,
          profileImageUrl: driver.profileImageUrl || null,
          carImage: driver.carImage || null,
        })),
        driversViewingCount: 0,
      },
      nearbyDrivers,
    });
  } catch (err) {
    console.error('POST /api/rides/passenger/find-driver', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/passenger/current-ride', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const [ride] = await query(
      `SELECT *
       FROM ride_requests
       WHERE passenger_user_id = ?
         AND (
           status IN ('requested', 'driver_found', 'driver_assigned', 'driver_arrived', 'in_progress')
         )
       ORDER BY
         COALESCE(completed_at, started_at, arrived_at, assigned_at, requested_at) DESC,
         id DESC
       LIMIT 1`,
      [req.userId]
    );

    if (!ride) {
      return res.json({ rideRequest: null, assignedDriver: null });
    }

    if (isOpenRideRequest(ride.status)) {
      await refreshOpenRideRequestState(ride.id);
      const [refreshedRide] = await query(
        `SELECT * FROM ride_requests WHERE id = ? LIMIT 1`,
        [ride.id]
      );
      if (refreshedRide) Object.assign(ride, refreshedRide);
    }

    const pickupCoordinate = {
      latitude: Number(ride.pickup_lat),
      longitude: Number(ride.pickup_lng),
    };

    const respondingDrivers = await query(
      `SELECT
         rr.driver_user_id,
         rr.status AS response_status,
         rr.responded_at,
         GREATEST(
           0,
           ${DRIVER_ACCEPT_OFFER_TTL_SECONDS} - TIMESTAMPDIFF(SECOND, rr.responded_at, CURRENT_TIMESTAMP)
         ) AS offer_remaining_seconds,
         da.driver_name,
         da.phone_number,
         da.vehicle_tier_key,
         da.vehicle_tier_name,
         da.vehicle_make,
         da.vehicle_model,
         COALESCE(NULLIF(TRIM(dv.number_plate), ''), da.number_plate) AS number_plate,
         da.car_photo_url,
         NULLIF(TRIM(dv.car_photo_front_url), '') AS car_photo_front_url,
         da.current_lat,
         da.current_lng,
         da.is_online,
         rr.driver_user_id AS profile_image_user_id
       FROM ride_request_driver_responses rr
       LEFT JOIN driver_availability da ON da.driver_user_id = rr.driver_user_id
       LEFT JOIN driver_vehicle dv ON dv.driver_user_id = rr.driver_user_id
       WHERE rr.ride_request_id = ?
         AND rr.status IN ('accepted', 'selected')
       ORDER BY rr.responded_at ASC`,
      [ride.id]
    );
    const driverStatsMap = await loadDriverRideStats([
      ...respondingDrivers.map((row) => row.driver_user_id),
      ride.driver_user_id,
    ]);

    const acceptedDrivers = await Promise.all(
      respondingDrivers.map(async (row) => ({
        ...await mapAcceptedDriverOfferWithRoadEta(
          attachDriverRideStats(row, driverStatsMap),
          pickupCoordinate,
          ride.final_estimated_amount || ride.estimated_amount
        ),
        profileImageUrl: await getUserProfileImageUrl(row.profile_image_user_id || row.driver_user_id),
      }))
    );

    const [driverAvailability] = await query(
      `SELECT
         da.driver_user_id,
         da.driver_name,
         da.phone_number,
         da.vehicle_tier_key,
         da.vehicle_tier_name,
         da.vehicle_make,
         da.vehicle_model,
         COALESCE(NULLIF(TRIM(dv.number_plate), ''), da.number_plate) AS number_plate,
         da.car_photo_url,
         NULLIF(TRIM(dv.car_photo_front_url), '') AS car_photo_front_url,
         COALESCE(dll.latitude, da.current_lat) AS current_lat,
         COALESCE(dll.longitude, da.current_lng) AS current_lng,
         da.last_seen_at,
         COALESCE(dll.server_received_at, da.location_updated_at) AS location_updated_at
       FROM driver_availability da
       LEFT JOIN driver_vehicle dv ON dv.driver_user_id = da.driver_user_id
       LEFT JOIN driver_latest_locations dll ON dll.driver_user_id = da.driver_user_id
       WHERE da.driver_user_id = ?
       LIMIT 1`,
      [ride.driver_user_id]
    );

    let assignedDriver = driverAvailability
      ? mapDriverAvailability(
          attachDriverRideStats({
            ...driverAvailability,
            estimated_amount: ride.estimated_amount,
            driver_user_id: driverAvailability.driver_user_id || ride.driver_user_id,
          }, driverStatsMap),
          pickupCoordinate
        )
      : (
          ride.driver_user_id
            ? acceptedDrivers.find((item) => item.id === ride.driver_user_id) || null
            : null
        );
    if (ride.driver_user_id && !assignedDriver?.coordinate) {
      const [liveLocation] = await query(
        `SELECT COALESCE(dll.latitude, da.current_lat) AS current_lat,
                COALESCE(dll.longitude, da.current_lng) AS current_lng,
                da.last_seen_at,
                COALESCE(dll.server_received_at, da.location_updated_at) AS location_updated_at,
                da.driver_name,
                da.phone_number
         FROM driver_availability da
         LEFT JOIN driver_latest_locations dll ON dll.driver_user_id = da.driver_user_id
         WHERE da.driver_user_id = ?
         LIMIT 1`,
        [ride.driver_user_id]
      );
      const liveCoordinate = toMapCoordinate(liveLocation?.current_lat, liveLocation?.current_lng);
      if (liveCoordinate) {
        assignedDriver = {
          ...(assignedDriver || {
            id: ride.driver_user_id,
            driverName: liveLocation.driver_name || ride.driver_name || 'Driver',
          }),
          coordinate: liveCoordinate,
          lastSeenAt: liveLocation.last_seen_at || assignedDriver?.lastSeenAt || null,
          locationUpdatedAt: liveLocation.location_updated_at || assignedDriver?.locationUpdatedAt || null,
          phoneNumber: assignedDriver?.phoneNumber || liveLocation.phone_number || null,
        };
      }
    }

    const driverCoordinate = assignedDriver?.coordinate || null;
    const driverLocationUpdatedAt = assignedDriver?.locationUpdatedAt || null;
    const driverLocationAgeSeconds = getLocationAgeSeconds(driverLocationUpdatedAt);
    const driverLocationFresh = isFreshDriverLocation(driverLocationUpdatedAt);
    const liveTargetCoordinate = getRideLiveTargetCoordinate(ride, pickupCoordinate);
    const liveApproachEstimate = driverLocationFresh && driverCoordinate
      ? await getDriverApproachEstimate(driverCoordinate, liveTargetCoordinate)
      : null;
    const liveDriverDistanceKm = liveApproachEstimate?.distanceKm ?? null;
    const liveDriverEtaMinutes = liveApproachEstimate?.etaMinutes ?? null;
    if (assignedDriver) {
      assignedDriver.locationFresh = driverLocationFresh;
      assignedDriver.locationAgeSeconds = driverLocationAgeSeconds;
      assignedDriver.etaMinutes = liveDriverEtaMinutes ?? assignedDriver.etaMinutes ?? null;
      assignedDriver.driverDistanceKm = driverLocationFresh && liveDriverDistanceKm !== null
        ? Number(liveDriverDistanceKm.toFixed(2))
        : assignedDriver.driverDistanceKm ?? null;
    }

    const viewingSnapshot = (ride.status === 'requested' || ride.status === 'driver_found')
      ? await loadDriversViewingSnapshot(ride.id)
      : { driversViewingCount: 0, visibleDriversPreview: [] };

    return res.json({
      rideRequest: {
        ...buildRideDiscountPayload(ride),
        ...buildRideStopsPayload(ride),
        ...buildRidePaymentPayload(ride),
        id: ride.id,
        publicId: ride.public_id,
        status: ride.status,
        stage: mapPassengerTripStage(ride.status),
        pickupLabel: ride.pickup_label,
        pickupCoordinate,
        dropoffLabel: ride.dropoff_label,
        dropoffCoordinate: {
          latitude: Number(ride.dropoff_lat),
          longitude: Number(ride.dropoff_lng),
        },
        estimatedDistanceKm: Number(ride.estimated_distance_km || 0),
        estimatedMinutes: Number(ride.estimated_minutes || 0),
        estimatedAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0),
        minimumFareAmount: getRideFareFloor(ride),
        tipAmount: Number(ride.tip_amount || 0),
        totalAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0) + Number(ride.tip_amount || 0),
        requestedTierKey: ride.requested_tier_key,
        requestedTierName: ride.requested_tier_name,
        routePolyline: ride.route_polyline || '',
        passengerCount: Number(ride.passenger_count || 1),
        requestedAt: toIsoOrNull(ride.requested_at),
        arrivedAt: toIsoOrNull(ride.arrived_at),
        passengerConfirmedAt: toIsoOrNull(ride.passenger_confirmed_at),
        ...buildPassengerSafetyPinPayload(ride),
        expiresAt: null,
        remainingSeconds: null,
        driverDistanceKm: driverLocationFresh && liveDriverDistanceKm !== null
          ? Number(liveDriverDistanceKm.toFixed(2))
          : (ride.driver_distance_km === null ? null : Number(ride.driver_distance_km)),
        driverEtaMinutes: liveDriverEtaMinutes ?? (ride.driver_eta_minutes === null ? null : Number(ride.driver_eta_minutes)),
        driverCoordinate,
        driverLocationFresh,
        driverLocationAgeSeconds,
        driverLocationUpdatedAt,
        passengerDriverRating: ride.passenger_driver_rating === null ? null : Number(ride.passenger_driver_rating),
        passengerDriverReview: ride.passenger_driver_review || '',
        passengerDriverFeedbackTags: parseJsonArray(ride.passenger_driver_feedback_tags),
        passengerDriverRatedAt: ride.passenger_driver_rated_at || null,
        driversViewingCount: viewingSnapshot.driversViewingCount,
        visibleDriversPreview: viewingSnapshot.visibleDriversPreview,
      },
      acceptedDrivers,
      assignedDriver,
    });
  } catch (err) {
    console.error('GET /api/rides/passenger/current-ride', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/passenger/:rideRequestId/status', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const [ride] = await query(
      `SELECT *
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    if (isOpenRideRequest(ride.status)) {
      await refreshOpenRideRequestState(ride.id);
      const [refreshedRide] = await query(
        `SELECT * FROM ride_requests WHERE id = ? AND passenger_user_id = ? LIMIT 1`,
        [rideRequestId, req.userId]
      );
      if (refreshedRide) Object.assign(ride, refreshedRide);
    }

    const pickupCoordinate = {
      latitude: Number(ride.pickup_lat),
      longitude: Number(ride.pickup_lng),
    };

    const needsAcceptedMarketplace = isOpenRideRequest(ride.status);
    let acceptedDrivers = [];
    let assignedDriver = null;

    if (needsAcceptedMarketplace) {
      const respondingDrivers = await query(
        `SELECT
           rr.driver_user_id,
           rr.status AS response_status,
           rr.responded_at,
           GREATEST(
             0,
             ${DRIVER_ACCEPT_OFFER_TTL_SECONDS} - TIMESTAMPDIFF(SECOND, rr.responded_at, CURRENT_TIMESTAMP)
           ) AS offer_remaining_seconds,
           da.driver_name,
           da.phone_number,
           da.vehicle_tier_key,
           da.vehicle_tier_name,
           da.vehicle_make,
           da.vehicle_model,
           COALESCE(NULLIF(TRIM(dv.number_plate), ''), da.number_plate) AS number_plate,
           da.car_photo_url,
           NULLIF(TRIM(dv.car_photo_front_url), '') AS car_photo_front_url,
           COALESCE(dll.latitude, da.current_lat) AS current_lat,
           COALESCE(dll.longitude, da.current_lng) AS current_lng,
           da.last_seen_at,
           COALESCE(dll.server_received_at, da.location_updated_at) AS location_updated_at,
           da.is_online,
           rr.driver_user_id AS profile_image_user_id
         FROM ride_request_driver_responses rr
         LEFT JOIN driver_availability da ON da.driver_user_id = rr.driver_user_id
         LEFT JOIN driver_vehicle dv ON dv.driver_user_id = rr.driver_user_id
         LEFT JOIN driver_latest_locations dll ON dll.driver_user_id = rr.driver_user_id
         WHERE rr.ride_request_id = ?
           AND rr.status IN ('accepted', 'selected')
         ORDER BY rr.responded_at ASC`,
        [rideRequestId]
      );
      const driverStatsMap = await loadDriverRideStats([
        ...respondingDrivers.map((row) => row.driver_user_id),
        ride.driver_user_id,
      ]);
      acceptedDrivers = await Promise.all(
        respondingDrivers.map(async (row) => ({
          ...await mapAcceptedDriverOfferWithRoadEta(
            attachDriverRideStats(row, driverStatsMap),
            pickupCoordinate,
            ride.final_estimated_amount || ride.estimated_amount
          ),
          // Don't block the live status poll on Clerk avatar lookups.
          profileImageUrl: null,
        }))
      );
      assignedDriver = ride.driver_user_id
        ? acceptedDrivers.find((item) => item.id === ride.driver_user_id) || null
        : null;
    }

    if (ride.driver_user_id) {
      const [liveLocation] = await query(
        `SELECT
           COALESCE(dll.latitude, da.current_lat) AS current_lat,
           COALESCE(dll.longitude, da.current_lng) AS current_lng,
           da.last_seen_at,
           COALESCE(dll.server_received_at, da.location_updated_at) AS location_updated_at,
           da.driver_name,
           da.phone_number,
           da.vehicle_tier_key,
           da.vehicle_tier_name,
           da.vehicle_make,
           da.vehicle_model,
           COALESCE(NULLIF(TRIM(dv.number_plate), ''), da.number_plate) AS number_plate,
           da.car_photo_url,
           NULLIF(TRIM(dv.car_photo_front_url), '') AS car_photo_front_url
         FROM driver_availability da
         LEFT JOIN driver_vehicle dv ON dv.driver_user_id = da.driver_user_id
         LEFT JOIN driver_latest_locations dll ON dll.driver_user_id = da.driver_user_id
         WHERE da.driver_user_id = ?
         LIMIT 1`,
        [ride.driver_user_id]
      );
      const liveCoordinate = toMapCoordinate(liveLocation?.current_lat, liveLocation?.current_lng);
      const driverStatsMap = await loadDriverRideStats([ride.driver_user_id]);
      const mappedAssigned = liveLocation
        ? mapDriverAvailability(attachDriverRideStats({
          ...liveLocation,
          driver_user_id: ride.driver_user_id,
          estimated_amount: ride.estimated_amount,
        }, driverStatsMap), pickupCoordinate)
        : null;
      assignedDriver = {
        ...(assignedDriver || mappedAssigned || {
          id: ride.driver_user_id,
          driverName: ride.driver_name || liveLocation?.driver_name || 'Driver',
        }),
        ...(mappedAssigned || {}),
        id: ride.driver_user_id,
        driverName: assignedDriver?.driverName
          || mappedAssigned?.driverName
          || ride.driver_name
          || liveLocation?.driver_name
          || 'Driver',
        phoneNumber: assignedDriver?.phoneNumber
          || mappedAssigned?.phoneNumber
          || liveLocation?.phone_number
          || ride.driver_phone
          || null,
        coordinate: liveCoordinate || assignedDriver?.coordinate || mappedAssigned?.coordinate || null,
        lastSeenAt: liveLocation?.last_seen_at || assignedDriver?.lastSeenAt || null,
        locationUpdatedAt: liveLocation?.location_updated_at || assignedDriver?.locationUpdatedAt || null,
        rating: assignedDriver?.rating
          ?? mappedAssigned?.rating
          ?? null,
        ratingCount: Number(assignedDriver?.ratingCount || 0) > 0
          ? Number(assignedDriver.ratingCount)
          : Number(mappedAssigned?.ratingCount || 0),
        // Avatar is optional UX — never stall status updates waiting on Clerk.
        profileImageUrl: assignedDriver?.profileImageUrl || mappedAssigned?.profileImageUrl || null,
      };
    }

    const driverCoordinate = assignedDriver?.coordinate || null;
    const driverLocationUpdatedAt = assignedDriver?.locationUpdatedAt || null;
    const driverLocationAgeSeconds = getLocationAgeSeconds(driverLocationUpdatedAt);
    const driverLocationFresh = isFreshDriverLocation(driverLocationUpdatedAt);
    if (ride.driver_user_id && ACTIVE_RIDE_STATUSES.includes(String(ride.status || '').toLowerCase())) {
      const alertKey = `${ride.driver_user_id}:${ride.id}`;
      if (driverLocationFresh) {
        driverTrackingAlertedAt.delete(alertKey);
      } else if (
        driverLocationAgeSeconds === null
        || driverLocationAgeSeconds >= DRIVER_TRACKING_STALE_AFTER_SECONDS
      ) {
        notifyDriverTrackingStale({
          driverUserId: ride.driver_user_id,
          rideRequestId: ride.id,
          locationAgeSeconds: driverLocationAgeSeconds,
        }).catch(() => {});
      }
    }
    const liveTargetCoordinate = getRideLiveTargetCoordinate(ride, pickupCoordinate);
    const liveApproachEstimate = driverLocationFresh && driverCoordinate
      ? await getDriverApproachEstimate(driverCoordinate, liveTargetCoordinate)
      : null;
    const liveDriverDistanceKm = liveApproachEstimate?.distanceKm ?? null;
    const liveDriverEtaMinutes = liveApproachEstimate?.etaMinutes ?? null;
    if (assignedDriver) {
      assignedDriver.locationFresh = driverLocationFresh;
      assignedDriver.locationAgeSeconds = driverLocationAgeSeconds;
      assignedDriver.etaMinutes = liveDriverEtaMinutes ?? assignedDriver.etaMinutes ?? null;
      assignedDriver.driverDistanceKm = driverLocationFresh && liveDriverDistanceKm !== null
        ? Number(liveDriverDistanceKm.toFixed(2))
        : assignedDriver.driverDistanceKm ?? null;
    }

    if (
      ride.driver_user_id
      && String(ride.status || '').toLowerCase() === 'driver_assigned'
      && driverLocationFresh
      && liveDriverDistanceKm !== null
      && liveDriverDistanceKm <= DRIVER_AUTO_ARRIVED_DISTANCE_KM
    ) {
      await query(
        `UPDATE ride_requests
         SET status = 'driver_arrived',
             arrived_at = COALESCE(arrived_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
           AND status = 'driver_assigned'
           AND driver_user_id = ?`,
        [ride.id, ride.driver_user_id]
      );
      ride.status = 'driver_arrived';
      ride.arrived_at = ride.arrived_at || new Date();
      emitRideStatusToPassenger(ride.passenger_user_id, {
        rideRequestId: ride.id,
        status: 'driver_arrived',
        stage: 'waiting_at_pickup',
        driverCoordinate,
        driverLocationUpdatedAt,
        arrivedAt: toIsoOrNull(ride.arrived_at),
        reason: 'auto_arrived_by_live_location',
      });
      emitRideStatusToDriver(ride.driver_user_id, {
        rideRequestId: ride.id,
        status: 'driver_arrived',
        stage: 'waiting_at_pickup',
        reason: 'auto_arrived_by_live_location',
      });
    }

    const viewingSnapshot = (ride.status === 'requested' || ride.status === 'driver_found')
      ? await loadDriversViewingSnapshot(rideRequestId)
      : { driversViewingCount: 0, visibleDriversPreview: [] };

    return res.json({
      rideRequest: {
        ...buildRideStopsPayload(ride),
        ...buildRidePaymentPayload(ride),
        ...buildRideDiscountPayload(ride),
        id: ride.id,
        publicId: ride.public_id,
        passengerName: ride.passenger_name || 'Passenger',
        driverName: ride.driver_name || assignedDriver?.driverName || 'Driver',
        status: ride.status,
        stage: mapPassengerTripStage(ride.status),
        pickupLabel: ride.pickup_label,
        pickupCoordinate,
        dropoffLabel: ride.dropoff_label,
        dropoffCoordinate: {
          latitude: Number(ride.dropoff_lat),
          longitude: Number(ride.dropoff_lng),
        },
        estimatedDistanceKm: Number(ride.estimated_distance_km || 0),
        estimatedMinutes: Number(ride.estimated_minutes || 0),
        estimatedAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0),
        minimumFareAmount: getRideFareFloor(ride),
        tipAmount: Number(ride.tip_amount || 0),
        totalAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0) + Number(ride.tip_amount || 0),
        requestedTierKey: ride.requested_tier_key,
        requestedTierName: ride.requested_tier_name,
        passengerCount: Number(ride.passenger_count || 1),
        requestedAt: toIsoOrNull(ride.requested_at),
        startedAt: toIsoOrNull(ride.started_at),
        arrivedAt: toIsoOrNull(ride.arrived_at),
        completedAt: toIsoOrNull(ride.completed_at),
        passengerConfirmedAt: toIsoOrNull(ride.passenger_confirmed_at),
        ...buildPassengerSafetyPinPayload(ride),
        expiresAt: null,
        remainingSeconds: null,
        driverDistanceKm: driverLocationFresh && liveDriverDistanceKm !== null
          ? Number(liveDriverDistanceKm.toFixed(2))
          : (ride.driver_distance_km === null ? null : Number(ride.driver_distance_km)),
        driverEtaMinutes: liveDriverEtaMinutes ?? (ride.driver_eta_minutes === null ? null : Number(ride.driver_eta_minutes)),
        driverCoordinate,
        driverLocationFresh,
        driverLocationAgeSeconds,
        driverLocationUpdatedAt,
        passengerDriverRating: ride.passenger_driver_rating === null ? null : Number(ride.passenger_driver_rating),
        passengerDriverReview: ride.passenger_driver_review || '',
        passengerDriverFeedbackTags: parseJsonArray(ride.passenger_driver_feedback_tags),
        passengerDriverRatedAt: ride.passenger_driver_rated_at || null,
        driversViewingCount: viewingSnapshot.driversViewingCount,
        visibleDriversPreview: viewingSnapshot.visibleDriversPreview,
      },
      acceptedDrivers,
      assignedDriver,
    });
  } catch (err) {
    console.error('GET /api/rides/passenger/:rideRequestId/status', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/passenger/:rideRequestId/details', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const [ride] = await query(
      `SELECT *
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    return res.json({
      ride: {
        ...buildRideDiscountPayload(ride),
        ...buildRideStopsPayload(ride),
        ...buildRidePaymentPayload(ride),
        id: ride.id,
        publicId: ride.public_id,
        pickupLabel: ride.pickup_label,
        dropoffLabel: ride.dropoff_label,
        estimatedAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0),
        tipAmount: Number(ride.tip_amount || 0),
        totalAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0) + Number(ride.tip_amount || 0),
        tierName: ride.requested_tier_name,
        driverName: ride.driver_name || null,
        driverPhone: ride.driver_phone || null,
        rawStatus: ride.status,
        status: mapPassengerRideStatus(ride.status),
        requestedAt: ride.requested_at,
        completedAt: ride.completed_at,
        cancelledAt: ride.cancelled_at,
        estimatedMinutes: Number(ride.estimated_minutes || 0),
        estimatedDistanceKm: Number(ride.estimated_distance_km || 0),
        passengerDriverRating: ride.passenger_driver_rating === null ? null : Number(ride.passenger_driver_rating),
        passengerDriverReview: ride.passenger_driver_review || '',
        passengerDriverFeedbackTags: parseJsonArray(ride.passenger_driver_feedback_tags),
        passengerDriverRatedAt: ride.passenger_driver_rated_at || null,
        driverPassengerRating: ride.driver_passenger_rating === null ? null : Number(ride.driver_passenger_rating),
        driverPassengerReview: ride.driver_passenger_review || '',
        driverPassengerFeedbackTags: parseJsonArray(ride.driver_passenger_feedback_tags),
        driverPassengerRatedAt: ride.driver_passenger_rated_at || null,
        canRateDriver: ride.status === 'completed' && !!ride.driver_user_id && ride.passenger_driver_rating === null,
        canTipDriver: ride.status === 'completed' && !!ride.driver_user_id && Number(ride.tip_amount || 0) <= 0 && String(ride.payment_status || '').toLowerCase() !== 'paid',
      },
    });
  } catch (err) {
    console.error('GET /api/rides/passenger/:rideRequestId/details', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/passenger/:rideRequestId/receipt', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const [ride] = await query(
      `SELECT
         rr.id,
         public_id,
         passenger_name,
         driver_name,
         requested_tier_name,
         pickup_label,
         dropoff_label,
         intermediate_stops_json,
         estimated_amount,
         original_estimated_amount,
         discount_amount,
         final_estimated_amount,
         tip_amount,
         payment_method,
         rr.status,
         requested_at,
         completed_at,
         dv.make AS vehicle_make,
         dv.model AS vehicle_model,
         dv.color AS vehicle_color,
         dv.number_plate,
         dv.operator_business_address,
         dv.operating_licence_number
       FROM ride_requests rr
       LEFT JOIN driver_vehicle dv ON dv.driver_user_id = rr.driver_user_id
       WHERE rr.id = ? AND rr.passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    const fileName = `trustcars-receipt-${ride.public_id || ride.id}.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.status(200).send(formatRideReceiptText(ride));
  } catch (err) {
    console.error('GET /api/rides/passenger/:rideRequestId/receipt', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/passenger/:rideRequestId/receipt-pdf', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const [ride] = await query(
      `SELECT
         rr.id,
         public_id,
         passenger_name,
         driver_name,
         requested_tier_name,
         pickup_label,
         dropoff_label,
         intermediate_stops_json,
         estimated_amount,
         original_estimated_amount,
         discount_amount,
         final_estimated_amount,
         tip_amount,
         payment_method,
         rr.status,
         requested_at,
         completed_at,
         dv.make AS vehicle_make,
         dv.model AS vehicle_model,
         dv.color AS vehicle_color,
         dv.number_plate,
         dv.operator_business_address,
         dv.operating_licence_number
       FROM ride_requests rr
       LEFT JOIN driver_vehicle dv ON dv.driver_user_id = rr.driver_user_id
       WHERE rr.id = ? AND rr.passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    const fileName = `trustcars-receipt-${ride.public_id || ride.id}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

    writeRideReceiptPdf(res, ride, {
      statusLabel: mapPassengerRideStatus(ride.status),
      footerText: 'Thank you for riding with Trust Express — Your Trusted Ride Partner.',
    });
  } catch (err) {
    console.error('GET /api/rides/passenger/:rideRequestId/receipt-pdf', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/passenger/:rideRequestId/lost-items', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    const itemDescription = String(req.body?.itemDescription || '').trim();
    const contactPhone = String(req.body?.contactPhone || '').trim();

    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }
    if (!itemDescription) {
      return res.status(400).json({ error: 'itemDescription is required' });
    }
    if (itemDescription.length > LOST_ITEM_MAX_LENGTH) {
      return res.status(400).json({ error: `itemDescription must be ${LOST_ITEM_MAX_LENGTH} characters or less` });
    }

    const [ride] = await query(
      `SELECT id, public_id, driver_user_id, status
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    const insertResult = await query(
      `INSERT INTO ride_lost_items (
         ride_request_id,
         ride_public_id,
         passenger_user_id,
         driver_user_id,
         item_description,
         contact_phone,
         case_reference,
         case_priority,
         status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      [
        rideRequestId,
        ride.public_id || null,
        req.userId,
        ride.driver_user_id || null,
        itemDescription,
        contactPhone || null,
        createCaseReference('LI', rideRequestId),
        'high',
      ]
    );

    return res.status(201).json({
      lostItemReport: {
        id: Number(insertResult?.insertId || 0),
        rideRequestId,
        status: 'open',
        itemDescription,
        contactPhone: contactPhone || null,
        followUpStatus: 'pending',
      },
    });
  } catch (err) {
    console.error('POST /api/rides/passenger/:rideRequestId/lost-items', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:rideRequestId/panic-alert', requireAuth, async (req, res) => {
  try {
    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const message = String(req.body?.message || '').trim();
    const alertStage = String(req.body?.alertStage || '').trim().toLowerCase();
    const latitude = req.body?.latitude === null || req.body?.latitude === undefined || req.body?.latitude === ''
      ? null
      : Number(req.body.latitude);
    const longitude = req.body?.longitude === null || req.body?.longitude === undefined || req.body?.longitude === ''
      ? null
      : Number(req.body.longitude);

    if (message.length > PANIC_ALERT_MESSAGE_MAX_LENGTH) {
      return res.status(400).json({ error: `message must be ${PANIC_ALERT_MESSAGE_MAX_LENGTH} characters or less` });
    }
    if (latitude !== null && !Number.isFinite(latitude)) {
      return res.status(400).json({ error: 'latitude must be a valid number' });
    }
    if (longitude !== null && !Number.isFinite(longitude)) {
      return res.status(400).json({ error: 'longitude must be a valid number' });
    }

    const [ride] = await query(
      `SELECT
         id,
         public_id,
         passenger_user_id,
         passenger_name,
         driver_user_id,
         driver_name,
         status
       FROM ride_requests
       WHERE id = ?
         AND status IN ('driver_assigned', 'driver_arrived', 'in_progress')
         AND (passenger_user_id = ? OR driver_user_id = ?)
       LIMIT 1`,
      [rideRequestId, req.userId, req.userId]
    );

    if (!ride) {
      return res.status(404).json({ error: 'Active ride not found for this user' });
    }

    const actorRole = ride.driver_user_id && ride.driver_user_id === req.userId ? 'driver' : 'passenger';
    const actorName = actorRole === 'driver' ? (ride.driver_name || 'Driver') : (ride.passenger_name || 'Passenger');
    const defaultMessage = actorRole === 'driver'
      ? 'Driver requested urgent admin assistance during an active ride.'
      : 'Passenger requested urgent admin assistance during an active ride.';
    const casePriority = actorRole === 'driver' ? 'critical' : 'high';

    const insertResult = await query(
      `INSERT INTO ride_panic_alerts (
         ride_request_id,
         ride_public_id,
         actor_role,
         actor_user_id,
         actor_name,
         passenger_user_id,
         passenger_name,
         driver_user_id,
         driver_name,
         ride_status,
         alert_stage,
         message,
         case_reference,
         case_priority,
         latitude,
         longitude,
         status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      [
        rideRequestId,
        ride.public_id || null,
        actorRole,
        req.userId,
        actorName,
        ride.passenger_user_id,
        ride.passenger_name || null,
        ride.driver_user_id || null,
        ride.driver_name || null,
        ride.status,
        alertStage || null,
        message || defaultMessage,
        createCaseReference('PA', rideRequestId),
        casePriority,
        latitude,
        longitude,
      ]
    );

    return res.status(201).json({
      panicAlert: {
        id: Number(insertResult?.insertId || 0),
        rideRequestId,
        actorRole,
        actorName,
        rideStatus: ride.status,
        alertStage: alertStage || null,
        message: message || defaultMessage,
        casePriority,
        latitude,
        longitude,
        status: 'open',
        followUpStatus: 'pending',
      },
    });
  } catch (err) {
    console.error('POST /api/rides/:rideRequestId/panic-alert', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/passenger/:rideRequestId/rate-driver', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    const rating = Number(req.body?.rating);
    const review = String(req.body?.review || '').trim();
    const feedbackTags = normalizeRatingTags(req.body?.feedbackTags);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be an integer from 1 to 5' });
    }

    const [ride] = await query(
      `SELECT id, driver_user_id, status
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }
    if (ride.status !== 'completed' || !ride.driver_user_id) {
      return res.status(409).json({ error: 'Driver can only be rated after a completed ride' });
    }

    await query(
      `UPDATE ride_requests
       SET passenger_driver_rating = ?,
           passenger_driver_review = ?,
           passenger_driver_feedback_tags = ?,
           passenger_driver_rated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND passenger_user_id = ?`,
      [rating, review || null, JSON.stringify(feedbackTags), rideRequestId, req.userId]
    );

    try {
      const driverUser = await getUserById(ride.driver_user_id);
      const pushToken = driverUser?.privateMetadata?.pushToken;
      if (pushToken) {
        await sendExpoPushNotifications({
          to: pushToken,
          title: 'New passenger rating',
          body: `You were rated ${rating} star${rating === 1 ? '' : 's'}.`,
          data: {
            type: 'driver_rating',
            rating,
            review,
            feedbackTags,
            rideRequestId,
          },
        });
      }
    } catch (pushError) {
      console.error('Failed to send driver rating push', pushError);
    }

    emitTripRatingToDriver(ride.driver_user_id, {
      rideRequestId,
      rating,
      review,
      feedbackTags,
      from: 'passenger',
    });

    setImmediate(() => {
      applyRatingAutomationAfterDriverRated(ride.driver_user_id).catch((automationError) => {
        console.error('[rides.rate-driver] rating automation failed', automationError);
      });
    });

    return res.json({
      ok: true,
      rating,
      review,
      feedbackTags,
    });
  } catch (err) {
    console.error('POST /api/rides/passenger/:rideRequestId/rate-driver', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/passenger/:rideRequestId/tip-driver', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    const amount = Number(req.body?.amount);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Tip amount must be greater than zero' });
    }
    if (amount > MAX_RIDE_TIP_AMOUNT) {
      return res.status(400).json({ error: `Tip amount must be $${MAX_RIDE_TIP_AMOUNT.toFixed(2)} or less` });
    }

    const normalizedAmount = Number(amount.toFixed(2));
    const [ride] = await query(
      `SELECT id, public_id, driver_user_id, status, tip_amount, payment_status
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }
    if (ride.status !== 'completed' || !ride.driver_user_id) {
      return res.status(409).json({ error: 'Drivers can only be tipped after a completed ride' });
    }
    if (Number(ride.tip_amount || 0) > 0) {
      return res.status(409).json({ error: 'A tip has already been added to this ride' });
    }
    if (String(ride.payment_status || '').toLowerCase() === 'paid') {
      return res.status(409).json({ error: 'This ride has already been paid. Add tips before payment.' });
    }

    await query(
      `UPDATE ride_requests
       SET tip_amount = ?,
           tipped_at = CURRENT_TIMESTAMP
       WHERE id = ? AND passenger_user_id = ?`,
      [normalizedAmount, rideRequestId, req.userId]
    );

    try {
      const driverUser = await getUserById(ride.driver_user_id);
      const pushToken = String(driverUser?.privateMetadata?.pushToken || '').trim();
      if (pushToken) {
        await sendExpoPushNotifications({
          to: pushToken,
          title: 'New passenger tip',
          body: `You received a $${normalizedAmount.toFixed(2)} tip.`,
          data: {
            type: 'driver_tip_received',
            rideRequestId,
            tipAmount: normalizedAmount,
          },
        });
      }
    } catch (pushError) {
      console.error('Failed to send driver tip push', pushError);
    }

    emitTripRatingToDriver(ride.driver_user_id, {
      rideRequestId,
      tipAmount: normalizedAmount,
      from: 'passenger',
      type: 'tip',
    });

    return res.status(201).json({
      ok: true,
      tipAmount: normalizedAmount,
    });
  } catch (err) {
    console.error('POST /api/rides/passenger/:rideRequestId/tip-driver', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/passenger/:rideRequestId/select-driver', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    const driverUserId = String(req.body?.driverUserId || '').trim();
    if (!Number.isInteger(rideRequestId) || !driverUserId) {
      return res.status(400).json({ error: 'rideRequestId and driverUserId are required' });
    }

    const [ride] = await query(
      'SELECT * FROM ride_requests WHERE id = ? AND passenger_user_id = ? LIMIT 1',
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    const [driverResponse] = await query(
      `SELECT status
       FROM ride_request_driver_responses
       WHERE ride_request_id = ?
         AND driver_user_id = ?
       LIMIT 1`,
      [rideRequestId, driverUserId]
    );
    if (!driverResponse || driverResponse.status !== 'accepted') {
      return res.status(409).json({ error: 'Selected driver has not accepted this request' });
    }

    const [driverAvailability] = await query(
      `SELECT *
       FROM driver_availability
       WHERE driver_user_id = ?
         AND is_online = 1
       LIMIT 1`,
      [driverUserId]
    );
    if (!driverAvailability) {
      return res.status(404).json({ error: 'Selected driver is no longer online' });
    }

    const pickupPoint = { latitude: Number(ride.pickup_lat), longitude: Number(ride.pickup_lng) };
    const driverPoint = { latitude: Number(driverAvailability.current_lat), longitude: Number(driverAvailability.current_lng) };
    const approachEstimate = await getDriverApproachEstimate(driverPoint, pickupPoint);
    const driverDistanceKm = approachEstimate.distanceKm;
    const driverEtaMinutes = approachEstimate.etaMinutes;

    const updateResult = await query(
      `UPDATE ride_requests
       SET driver_user_id = ?,
           driver_name = ?,
           driver_phone = ?,
           driver_distance_km = ?,
           driver_eta_minutes = ?,
           status = 'driver_assigned',
           assigned_at = CURRENT_TIMESTAMP
       WHERE id = ? AND passenger_user_id = ? AND status IN ('requested', 'driver_found')`,
      [
        driverUserId,
        driverAvailability.driver_name,
        driverAvailability.phone_number,
        Number(driverDistanceKm.toFixed(2)),
        driverEtaMinutes,
        rideRequestId,
        req.userId,
      ]
    );

    if (Number(updateResult?.affectedRows || 0) < 1) {
      return res.status(409).json({ error: 'This ride could not be assigned to the selected driver anymore. Please refresh and choose again.' });
    }

    const [confirmedRide] = await query(
      `SELECT id, driver_user_id, status
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (String(confirmedRide?.driver_user_id || '') !== driverUserId) {
      console.error('[rides.selectDriver] selected driver mismatch after assignment', {
        rideRequestId,
        passengerUserId: req.userId,
        requestedDriverUserId: driverUserId,
        assignedDriverUserId: confirmedRide?.driver_user_id || null,
        status: confirmedRide?.status || null,
      });
      return res.status(409).json({
        error: 'This ride was assigned to a different driver. Please refresh and check the trip before continuing.',
        assignedDriverUserId: confirmedRide?.driver_user_id || null,
      });
    }

    await query(
      `UPDATE ride_request_driver_responses
       SET status = CASE WHEN driver_user_id = ? THEN 'selected' ELSE status END,
           selected_at = CASE WHEN driver_user_id = ? THEN CURRENT_TIMESTAMP ELSE selected_at END
       WHERE ride_request_id = ?`,
      [driverUserId, driverUserId, rideRequestId]
    );

    await query(
      `UPDATE driver_availability
       SET is_online = 0,
           last_seen_at = CURRENT_TIMESTAMP
       WHERE driver_user_id = ?`,
      [driverUserId]
    );

    if (Number(ride.discount_code_id || 0) > 0 || Number(ride.discount_amount || 0) > 0) {
      await syncDiscountRedemptionForRide({
        rideRequestId,
        passengerUserId: req.userId,
        driverUserId,
        discount: {
          id: ride.discount_code_id,
          code: ride.discount_code,
          discountType: ride.discount_type,
          discountValue: Number(ride.discount_value || 0),
          originalFareAmount: Number(ride.original_estimated_amount || ride.estimated_amount || 0),
          discountAmount: Number(ride.discount_amount || 0),
          finalFareAmount: Number(ride.final_estimated_amount || ride.estimated_amount || 0),
          driverReimbursementAmount: Number(ride.driver_reimbursement_amount || 0),
        },
      });
    }

    await assignSafetyPinIfNeeded(rideRequestId, new Date());

    const [assignedRide] = await query(
      'SELECT * FROM ride_requests WHERE id = ? LIMIT 1',
      [rideRequestId]
    );
    const safetyPinPayload = buildPassengerSafetyPinPayload(assignedRide || ride);

    emitRideStatusToPassenger(req.userId, {
      rideRequestId,
      status: 'driver_assigned',
      driverUserId,
      driverCoordinate: {
        latitude: Number(driverAvailability.current_lat),
        longitude: Number(driverAvailability.current_lng),
      },
    });
    emitRideStatusToDriver(driverUserId, {
      rideRequestId,
      status: 'driver_assigned',
      passengerUserId: req.userId,
    });

    const otherDriverIds = await query(
      `SELECT driver_user_id
       FROM ride_request_driver_responses
       WHERE ride_request_id = ?
         AND driver_user_id <> ?`,
      [rideRequestId, driverUserId]
    );

    otherDriverIds.forEach((row) => {
      emitRideRequestRemovedFromDriver(row.driver_user_id, {
        rideRequestId,
        reason: 'selected_by_passenger',
      });
    });

    const assignedDriver = mapDriverAvailability(
      {
        ...driverAvailability,
        estimated_amount: ride.final_estimated_amount || ride.estimated_amount,
      },
      pickupPoint
    );

    return res.json({
      rideRequest: {
        id: rideRequestId,
        status: 'driver_assigned',
        driverUserId,
        driverDistanceKm: Number(driverDistanceKm.toFixed(2)),
        driverEtaMinutes,
        ...safetyPinPayload,
      },
      assignedDriver,
    });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/select-driver', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/passenger/:rideRequestId/decline-driver', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    const driverUserId = String(req.body?.driverUserId || '').trim();
    if (!Number.isInteger(rideRequestId) || !driverUserId) {
      return res.status(400).json({ error: 'rideRequestId and driverUserId are required' });
    }

    const [ride] = await query(
      `SELECT *
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ? AND status IN ('requested', 'driver_found')
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    const [driverResponse] = await query(
      `SELECT status
       FROM ride_request_driver_responses
       WHERE ride_request_id = ? AND driver_user_id = ?
       LIMIT 1`,
      [rideRequestId, driverUserId]
    );
    if (!driverResponse || String(driverResponse.status || '') !== 'accepted') {
      return res.status(409).json({ error: 'This driver is no longer awaiting your selection' });
    }

    await query(
      `UPDATE ride_request_driver_responses
       SET status = 'pending',
           responded_at = DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ${DRIVER_REQUEST_REOFFER_DELAY_SECONDS} SECOND)
       WHERE ride_request_id = ?
         AND driver_user_id = ?
         AND status = 'accepted'`,
      [rideRequestId, driverUserId]
    );

    const [acceptedCountRow] = await query(
      `SELECT COUNT(*) AS total
       FROM ride_request_driver_responses
       WHERE ride_request_id = ?
         AND status IN ('accepted', 'selected')`,
      [rideRequestId]
    );
    const acceptedCount = Number(acceptedCountRow?.total || 0);
    const nextRideStatus = acceptedCount > 0 ? 'driver_found' : 'requested';

    await query(
      `UPDATE ride_requests
       SET status = ?,
           driver_found_at = CASE WHEN ? = 'requested' THEN NULL ELSE driver_found_at END
       WHERE id = ?
         AND passenger_user_id = ?
         AND status IN ('requested', 'driver_found')
         AND driver_user_id IS NULL`,
      [nextRideStatus, nextRideStatus, rideRequestId, req.userId]
    );

    emitRideRequestRemovedFromDriver(driverUserId, {
      rideRequestId,
      reason: 'declined_by_passenger',
    });
    emitRideStatusToDriver(driverUserId, {
      rideRequestId,
      status: 'pending',
      passengerUserId: req.userId,
      reason: 'declined_by_passenger',
    });

    return res.json({
      ok: true,
      rideRequest: {
        id: rideRequestId,
        status: nextRideStatus,
      },
    });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/decline-driver', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/passenger/:rideRequestId/cancel', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    await query(
      `UPDATE ride_requests
       SET status = 'cancelled',
           cancellation_reason = ?,
           cancelled_by = 'passenger',
           cancelled_at = CURRENT_TIMESTAMP
       WHERE id = ? AND passenger_user_id = ?`,
      [String(req.body?.reason || 'Passenger cancelled').trim(), rideRequestId, req.userId]
    );

    const affectedDrivers = await query(
      `SELECT driver_user_id
       FROM ride_request_driver_responses
       WHERE ride_request_id = ?`,
      [rideRequestId]
    );

    affectedDrivers.forEach((row) => {
      emitRideRequestRemovedFromDriver(row.driver_user_id, {
        rideRequestId,
        reason: 'passenger_cancelled',
      });
      emitRideStatusToDriver(row.driver_user_id, {
        rideRequestId,
        status: 'cancelled',
        passengerUserId: req.userId,
      });
    });

    emitRideStatusToPassenger(req.userId, {
      rideRequestId,
      status: 'cancelled',
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/cancel', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

function getRideFareFloor(ride) {
  const original = Number(ride?.original_estimated_amount || ride?.estimated_amount || 0);
  const discount = Number(ride?.discount_amount || 0);
  return Math.max(0, Number((original - discount).toFixed(2)));
}

router.patch('/passenger/:rideRequestId/fare', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;
    if (!PASSENGER_FARE_EDITING_ENABLED) {
      return res.status(409).json({ error: 'The fare is fixed for the ride and tier you chose.' });
    }

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const [ride] = await query(
      `SELECT id, status, driver_user_id, estimated_amount, original_estimated_amount, discount_amount, final_estimated_amount
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );
    if (!ride) return res.status(404).json({ error: 'Ride request not found' });
    if (!['requested', 'driver_found'].includes(String(ride.status)) || ride.driver_user_id) {
      return res.status(409).json({ error: 'The fare can only be changed while you are still looking for a driver.' });
    }

    const floor = getRideFareFloor(ride);
    const ceiling = Math.ceil(Math.max(floor * 2, floor + 5));
    const amount = Number(Number(req.body?.amount).toFixed(2));
    if (!Number.isFinite(amount) || amount < floor || amount > ceiling) {
      return res.status(400).json({
        error: `Choose a fare between $${floor.toFixed(2)} and $${ceiling.toFixed(2)}.`,
        minimumFareAmount: floor,
        maximumFareAmount: ceiling,
      });
    }

    await query(
      `UPDATE ride_requests
       SET estimated_amount = ?, final_estimated_amount = ?
       WHERE id = ? AND passenger_user_id = ? AND status IN ('requested', 'driver_found') AND driver_user_id IS NULL`,
      [amount, amount, rideRequestId, req.userId]
    );

    const offeredDrivers = await query(
      `SELECT driver_user_id
       FROM ride_request_driver_responses
       WHERE ride_request_id = ? AND status IN ('pending', 'accepted')`,
      [rideRequestId]
    );
    offeredDrivers.forEach((row) => {
      emitToUser(row.driver_user_id, 'ride_request:fare_updated', { rideRequestId, amount });
    });
    emitRideStatusToPassenger(req.userId, { rideRequestId, status: ride.status, fareAmount: amount });

    return res.json({ ok: true, fareAmount: amount, minimumFareAmount: floor, maximumFareAmount: ceiling });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/fare', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/passenger/:rideRequestId/arrived', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    await query(
      `UPDATE ride_requests
       SET status = 'driver_arrived', arrived_at = CURRENT_TIMESTAMP
       WHERE id = ? AND passenger_user_id = ? AND status IN ('driver_assigned', 'driver_found')`,
      [rideRequestId, req.userId]
    );
    const arrivedAt = new Date().toISOString();

    await assignSafetyPinIfNeeded(rideRequestId, new Date());

    const [ride] = await query(
      'SELECT * FROM ride_requests WHERE id = ? AND passenger_user_id = ? LIMIT 1',
      [rideRequestId, req.userId]
    );
    const safetyPinPayload = buildPassengerSafetyPinPayload(ride);
    if (ride?.driver_user_id) {
      emitRideStatusToDriver(ride.driver_user_id, {
        rideRequestId,
        status: 'driver_arrived',
        arrivedAt,
        passengerUserId: req.userId,
      });
    }
    emitRideStatusToPassenger(req.userId, {
      rideRequestId,
      status: 'driver_arrived',
      arrivedAt,
      ...safetyPinPayload,
    });

    return res.json({ ok: true, arrivedAt, ...safetyPinPayload });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/arrived', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/passenger/:rideRequestId/confirm-pickup', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    await query(
      `UPDATE ride_requests
       SET passenger_confirmed_at = COALESCE(passenger_confirmed_at, CURRENT_TIMESTAMP)
       WHERE id = ?
         AND passenger_user_id = ?
         AND status = 'driver_arrived'
         AND passenger_confirmed_at IS NULL`,
      [rideRequestId, req.userId]
    );

    await assignSafetyPinIfNeeded(rideRequestId, new Date());

    const [ride] = await query(
      `SELECT *
       FROM ride_requests
       WHERE id = ? AND passenger_user_id = ?
       LIMIT 1`,
      [rideRequestId, req.userId]
    );

    if (!ride) {
      return res.status(404).json({ error: 'Ride request not found' });
    }

    const confirmedAt = toIsoOrNull(ride.passenger_confirmed_at);
    if (!confirmedAt) {
      return res.status(409).json({ error: 'Wait until your driver has arrived at pickup before confirming.' });
    }

    const safetyPinPayload = buildPassengerSafetyPinPayload(ride);

    if (ride?.driver_user_id) {
      emitRideStatusToDriver(ride.driver_user_id, {
        rideRequestId,
        status: 'passenger_confirmed',
        confirmedAt,
        passengerUserId: req.userId,
      });

      Promise.resolve().then(async () => {
        const driverUser = await getUserById(ride.driver_user_id);
        const pushToken = String(driverUser?.privateMetadata?.pushToken || '').trim();
        const fcmToken = String(driverUser?.privateMetadata?.fcmToken || '').trim();
        const pushPayload = {
          title: 'Passenger is coming',
          body: 'Your passenger confirmed they are on their way to the pickup point.',
          data: {
            type: 'passenger_confirmed',
            rideRequestId: String(rideRequestId),
            confirmedAt,
          },
        };
        if (pushToken) {
          await sendExpoPushNotifications({
            to: pushToken,
            ...pushPayload,
          });
        }
        if (fcmToken) {
          await sendFcmNotifications({
            to: fcmToken,
            ...pushPayload,
          });
        }
      }).catch((pushError) => {
        console.error('PATCH /api/rides/passenger/:rideRequestId/confirm-pickup push', pushError);
      });
    }
    emitRideStatusToPassenger(req.userId, {
      rideRequestId,
      confirmedAt,
      ...safetyPinPayload,
    });

    return res.json({ ok: true, confirmedAt, ...safetyPinPayload });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/confirm-pickup', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/passenger/:rideRequestId/complete', requireAuth, async (req, res) => {
  try {
    const user = await requirePassenger(req, res);
    if (!user) return;

    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    await query(
      `UPDATE ride_requests
       SET status = 'completed',
           completed_at = CURRENT_TIMESTAMP,
           actual_distance_km = COALESCE(actual_distance_km, route_distance_km, estimated_distance_km),
           actual_minutes = GREATEST(
             1,
             TIMESTAMPDIFF(
               MINUTE,
               COALESCE(started_at, assigned_at, requested_at),
               CURRENT_TIMESTAMP
             )
           )
       WHERE id = ? AND passenger_user_id = ? AND status IN ('driver_arrived', 'in_progress', 'driver_assigned')`,
      [rideRequestId, req.userId]
    );

    const [ride] = await query(
      'SELECT driver_user_id FROM ride_requests WHERE id = ? AND passenger_user_id = ? LIMIT 1',
      [rideRequestId, req.userId]
    );
    if (ride?.driver_user_id) {
      emitRideStatusToDriver(ride.driver_user_id, {
        rideRequestId,
        status: 'completed',
        passengerUserId: req.userId,
      });
    }
    emitRideStatusToPassenger(req.userId, {
      rideRequestId,
      status: 'completed',
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/rides/passenger/:rideRequestId/complete', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:rideRequestId/messages', requireAuth, async (req, res) => {
  try {
    const rideRequestId = Number(req.params.rideRequestId);
    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }

    const chat = await loadAuthorizedRideChat(rideRequestId, req.userId);
    if (!chat) {
      return res.status(404).json({ error: 'Ride chat not found' });
    }

    const rows = await query(
      `SELECT
         id,
         ride_request_id,
         sender_user_id,
         recipient_user_id,
         sender_role,
         message,
         created_at,
         read_at
       FROM ride_messages
       WHERE ride_request_id = ?
       ORDER BY created_at ASC, id ASC`,
      [rideRequestId]
    );

    await query(
      `UPDATE ride_messages
       SET read_at = CURRENT_TIMESTAMP
       WHERE ride_request_id = ?
         AND recipient_user_id = ?
         AND read_at IS NULL`,
      [rideRequestId, req.userId]
    );

    return res.json({
      rideRequestId,
      chatTitle: chat.chatTitle,
      messages: rows.map(mapRideMessage),
    });
  } catch (err) {
    console.error('GET /api/rides/:rideRequestId/messages', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:rideRequestId/messages', requireAuth, async (req, res) => {
  try {
    const rideRequestId = Number(req.params.rideRequestId);
    const message = String(req.body?.message || '').trim();

    if (!Number.isInteger(rideRequestId)) {
      return res.status(400).json({ error: 'Invalid rideRequestId' });
    }
    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }
    if (message.length > 1000) {
      return res.status(400).json({ error: 'Message is too long' });
    }

    const chat = await loadAuthorizedRideChat(rideRequestId, req.userId);
    if (!chat) {
      return res.status(404).json({ error: 'Ride chat not found' });
    }
    if (!chat.recipientUserId) {
      return res.status(409).json({ error: 'Chat is not available until a driver has been assigned' });
    }
    if (['cancelled', 'expired'].includes(String(chat.ride?.status || ''))) {
      return res.status(409).json({ error: 'Chat is not available for this ride anymore' });
    }

    const insertResult = await query(
      `INSERT INTO ride_messages (
         ride_request_id,
         sender_user_id,
         recipient_user_id,
         sender_role,
         message
       ) VALUES (?, ?, ?, ?, ?)`,
      [rideRequestId, req.userId, chat.recipientUserId, chat.senderRole, message]
    );

    const messageId = Number(insertResult?.insertId || 0);
    const [row] = await query(
      `SELECT
         id,
         ride_request_id,
         sender_user_id,
         recipient_user_id,
         sender_role,
         message,
         created_at,
         read_at
       FROM ride_messages
       WHERE id = ?
       LIMIT 1`,
      [messageId]
    );

    const messageRecord = row ? mapRideMessage(row) : null;
    const senderUser = await getUserById(req.userId).catch(() => null);
    const senderName = [senderUser?.firstName, senderUser?.lastName].filter(Boolean).join(' ').trim() || (chat.senderRole === 'driver' ? 'Driver' : 'Passenger');
    const recipientUser = await getUserById(chat.recipientUserId).catch(() => null);
    const recipientPushToken = String(recipientUser?.privateMetadata?.pushToken || '').trim();

    emitRideChatMessageToUser(chat.recipientUserId, {
      rideRequestId,
      messageId,
      senderUserId: req.userId,
      senderRole: chat.senderRole,
    });
    emitRideChatMessageToUser(req.userId, {
      rideRequestId,
      messageId,
      senderUserId: req.userId,
      senderRole: chat.senderRole,
    });

    if (recipientPushToken) {
      sendExpoPushNotifications({
        to: recipientPushToken,
        title: senderName,
        body: message,
        data: {
          type: 'ride_chat_message',
          rideRequestId,
        },
      }).catch((pushError) => {
        console.error('POST /api/rides/:rideRequestId/messages push', pushError);
      });
    }

    return res.status(201).json({
      messageRecord,
    });
  } catch (err) {
    console.error('POST /api/rides/:rideRequestId/messages', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

const rideOfferLastWaveAt = new Map();

function getRideOfferRadiusKm(elapsedSeconds) {
  let radiusKm = RIDE_OFFER_RADIUS_STEPS[0].radiusKm;
  for (const step of RIDE_OFFER_RADIUS_STEPS) {
    if (elapsedSeconds >= step.afterSeconds) radiusKm = step.radiusKm;
  }
  return radiusKm;
}

async function expandOfferForRide(ride) {
  const rideRequestId = Number(ride.id);
  const elapsedSeconds = Math.max(0, Number(ride.elapsed_seconds || 0));
  const lastWaveAt = rideOfferLastWaveAt.get(rideRequestId) || 0;
  if (Date.now() - lastWaveAt < RIDE_OFFER_WAVE_MIN_GAP_SECONDS * 1000) return;
  if (elapsedSeconds < RIDE_OFFER_WAVE_MIN_GAP_SECONDS) return;

  const offeredRows = await query(
    `SELECT driver_user_id, status
     FROM ride_request_driver_responses
     WHERE ride_request_id = ?`,
    [rideRequestId]
  );
  // Expired offers are re-sent: the passenger keeps searching long after a single offer's countdown ends.
  const expiredIds = new Set(
    offeredRows.filter((row) => row.status === 'expired').map((row) => String(row.driver_user_id))
  );
  const offeredIds = offeredRows
    .filter((row) => row.status !== 'expired')
    .map((row) => String(row.driver_user_id));
  const remainingCapacity = RIDE_OFFER_MAX_TOTAL_DRIVERS - offeredIds.length;
  if (remainingCapacity <= 0) return;

  const pickupPoint = toMapCoordinate(ride.pickup_lat, ride.pickup_lng);
  if (!pickupPoint) return;

  rideOfferLastWaveAt.set(rideRequestId, Date.now());
  const radiusKm = getRideOfferRadiusKm(elapsedSeconds);
  const finalAmount = Number(ride.final_estimated_amount || ride.estimated_amount || 0);
  const nextDriversBase = await loadEligibleDriversForRide({
    pickupPoint,
    estimatedAmount: Number(ride.original_estimated_amount || ride.estimated_amount || 0),
    tierKey: ride.requested_tier_key,
    countryCode: ride.country_code || null,
    radiusKm,
    excludeDriverIds: offeredIds,
    limit: Math.min(RIDE_OFFER_WAVE_BATCH_SIZE, remainingCapacity),
  });
  if (!nextDriversBase.length) return;

  const nextDrivers = nextDriversBase.map((driver) => ({
    ...driver,
    amount: finalAmount,
    profileImageUrl: null,
  }));

  // Ride may have been accepted or cancelled while drivers were being loaded.
  const [stillOpen] = await query(
    `SELECT id FROM ride_requests
     WHERE id = ? AND status = 'requested' AND driver_user_id IS NULL
     LIMIT 1`,
    [rideRequestId]
  );
  if (!stillOpen) return;

  await createPendingDriverOffers(rideRequestId, nextDrivers, { pickupPoint });

  const pickupLabel = String(ride.pickup_label || '').trim();
  const dropoffLabel = String(ride.dropoff_label || '').trim();
  const emittedAt = new Date().toISOString();
  nextDrivers.forEach((driver) => {
    emitRideRequestToDriver(driver.id, {
      rideRequestId,
      publicId: ride.public_id,
      passengerUserId: ride.passenger_user_id,
      passengerName: ride.passenger_name,
      pickupLabel,
      dropoffLabel,
      requestedTierKey: ride.requested_tier_key,
      requestedTierName: ride.requested_tier_name,
      passengerCount: Number(ride.passenger_count || 1),
      paymentMethod: ride.payment_method,
      requestedAt: toIsoOrNull(ride.requested_at),
      emittedAt,
    });
  });

  console.log('[rides.offerExpansion] wave sent', {
    rideRequestId,
    elapsedSeconds,
    radiusKm,
    previouslyOffered: offeredIds.length,
    newDriverIds: nextDrivers.filter((driver) => !expiredIds.has(String(driver.id))).map((driver) => driver.id),
    reofferedDriverIds: nextDrivers.filter((driver) => expiredIds.has(String(driver.id))).map((driver) => driver.id),
  });

  notifyDriversAboutRideRequest({
    drivers: nextDrivers,
    passengerName: ride.passenger_name,
    pickupLabel,
    dropoffLabel,
    intermediateStops: parseJsonArray(ride.intermediate_stops_json),
    rideRequestId,
    publicId: ride.public_id,
    tierName: ride.requested_tier_name,
    passengerCount: Number(ride.passenger_count || 1),
  }).catch((error) => {
    console.error('[rides.offerExpansion] notify failed', {
      rideRequestId,
      message: error?.message || String(error),
    });
  });
}

let rideOfferExpansionRunning = false;

export async function expandOpenRideOffers() {
  if (rideOfferExpansionRunning) return;
  rideOfferExpansionRunning = true;
  try {
    // Marks timed-out pending offers as expired so they can be re-offered below.
    await refreshOpenRideOffers().catch((error) => {
      console.error('[rides.offerExpansion] offer refresh failed', error?.message || error);
    });

    const openRides = await query(
      `SELECT
         r.id,
         r.public_id,
         r.passenger_user_id,
         r.passenger_name,
         r.passenger_count,
         r.requested_tier_key,
         r.requested_tier_name,
         r.pickup_label,
         r.pickup_lat,
         r.pickup_lng,
         r.dropoff_label,
         r.intermediate_stops_json,
         r.estimated_amount,
         r.original_estimated_amount,
         r.final_estimated_amount,
         r.payment_method,
         r.country_code,
         r.requested_at,
         TIMESTAMPDIFF(SECOND, r.requested_at, CURRENT_TIMESTAMP) AS elapsed_seconds
       FROM ride_requests r
       WHERE r.status = 'requested'
         AND r.driver_user_id IS NULL
         AND r.passenger_user_id IS NOT NULL
         AND r.public_id NOT LIKE 'SIM-%'
         AND r.requested_at >= (CURRENT_TIMESTAMP - INTERVAL ${RIDE_OFFER_EXPANSION_WINDOW_MINUTES} MINUTE)`
    );

    const openIds = new Set(openRides.map((ride) => Number(ride.id)));
    for (const rideId of rideOfferLastWaveAt.keys()) {
      if (!openIds.has(rideId)) rideOfferLastWaveAt.delete(rideId);
    }

    for (const ride of openRides) {
      try {
        await expandOfferForRide(ride);
      } catch (error) {
        console.error('[rides.offerExpansion] ride failed', {
          rideRequestId: ride.id,
          message: error?.message || String(error),
        });
      }
    }
  } catch (error) {
    console.error('[rides.offerExpansion] sweep failed', error?.message || error);
  } finally {
    rideOfferExpansionRunning = false;
  }
}

let rideOfferExpansionTimer = null;

export function startRideOfferExpansionLoop() {
  if (rideOfferExpansionTimer) return;
  rideOfferExpansionTimer = setInterval(() => {
    expandOpenRideOffers();
  }, RIDE_OFFER_EXPANSION_INTERVAL_MS);
  rideOfferExpansionTimer.unref?.();
}

export default router;
