/**
 * Backend connection - BASE_URL and helpers for API routes.
 */
import { getRegistrationCityPayload } from './lib/registrationCity';
import { configureServiceAreas } from './constants/serviceArea';

const PRODUCTION_BASE_URL = 'https://ridehailcarsserver.online';
const DEVELOPMENT_BASE_URL = 'http://192.168.100.171:5000';
export const BASE_URL = __DEV__ ? DEVELOPMENT_BASE_URL : PRODUCTION_BASE_URL;
// Optional global auth error handler (set from App.js) – e.g. to auto sign the user out on 401.
let authErrorHandler = null;
export function setApiAuthErrorHandler(handler) {
  authErrorHandler = typeof handler === 'function' ? handler : null;
}

export function getApiUrl(path) {
  const base = BASE_URL.replace(/\/$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${base}${p}`;
}

function getFriendlyUploadErrorMessage(status, fallbackMessage) {
  if (status === 0) {
    return 'Upload could not reach the server. Please check your internet connection and try again. If this keeps happening, the photo may be too large or the server upload limit is blocking it.';
  }
  if (status === 400) {
    return fallbackMessage || 'The selected file could not be uploaded. Please choose a clear JPG or PNG image and try again.';
  }
  if (status === 401) {
    return 'Your session expired before the upload finished. Please sign in again and retry.';
  }
  if (status === 413) {
    return fallbackMessage || 'The selected photo is too large. Please retake it with a lower camera setting or choose a smaller image.';
  }
  if (status === 429) {
    return 'Too many upload attempts right now. Please wait a moment and try again.';
  }
  if (status >= 500) {
    return 'The server could not save the upload right now. Please try again in a moment.';
  }
  return fallbackMessage || 'Upload failed. Please try again.';
}

/**
 * Uploaded files are stored as /uploads/... on our API host. Older sessions may have
 * full URLs pointing at a dev IP or old domain — always resolve /uploads/ against current BASE_URL.
 * External URLs (e.g. Clerk avatars) are returned unchanged.
 */
export function resolveUploadedMediaUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  if (raw.startsWith('./') || raw.startsWith('../')) return null;

  const uploadsIdx = raw.indexOf('/uploads/');
  if (uploadsIdx >= 0) {
    const pathOnly = raw.slice(uploadsIdx).split('?')[0];
    return getApiUrl(pathOnly);
  }
  if (raw.startsWith('/')) return getApiUrl(raw);
  if (raw.startsWith('uploads/')) return getApiUrl(`/${raw}`);

  try {
    const parsed = new URL(raw);
    if (parsed.pathname.startsWith('/uploads/')) {
      return getApiUrl(parsed.pathname);
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return raw;
  } catch {
    // ignore
  }
  return null;
}

function getFriendlyApiErrorMessage(status, fallbackMessage) {
  if (status === 401) {
    return 'Session expired. Please sign in again.';
  }
  if (status === 429) {
    return 'Too many requests right now. Please wait a moment and try again.';
  }
  if (/Smile&Pay|SmilePay/i.test(String(fallbackMessage || ''))) {
    return fallbackMessage;
  }
  if (status >= 500) {
    return 'Something went wrong on our side. Please try again in a moment.';
  }
  return fallbackMessage || 'Something went wrong. Please try again.';
}

export async function apiFetch(path, options = {}, token) {
  const { suppressAuthErrorHandler = false, ...fetchOptions } = options || {};
  const url = getApiUrl(path);
  const headers = { ...(fetchOptions.headers || {}) };
  if (fetchOptions.body === undefined || typeof fetchOptions.body === 'string') headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  let data = {};
  try {
    res = await fetch(url, { ...fetchOptions, headers });
    data = await res.json().catch(() => ({}));
  } catch (error) {
    const err = new Error('Could not reach Trust Express right now. Please try again.');
    err.status = 0;
    err.cause = error;
    throw err;
  }
  if (!res.ok) {
    const message = getFriendlyApiErrorMessage(res.status, data?.error);
    const err = new Error(message);
    err.status = res.status;
    err.code = data?.code || null;
    err.restriction = data?.restriction || null;
    // If the backend reports an auth problem, trigger the global handler so the app can log out.
    if (
      authErrorHandler
      && !suppressAuthErrorHandler
      && (
        res.status === 401
        || err.code === 'ACCOUNT_RESTRICTED'
        || err.code === 'ACCOUNT_LOGIN_RESTRICTED'
        || err.code === 'ACCOUNT_BLOCKED'
        || err.code === 'ACCOUNT_FLAGGED'
      )
    ) {
      try {
        authErrorHandler(err, data);
      } catch {
        // ignore handler errors – still throw the original error
      }
    }
    throw err;
  }
  return data;
}

export async function registerUser(token, payload) {
  const registrationCityPayload = await getRegistrationCityPayload().catch(() => ({}));
  const explicitCountryCode = String(payload?.registrationCountryCode || '').trim().toUpperCase();
  return apiFetch(
    '/api/users/register',
    {
      method: 'POST',
      body: JSON.stringify({
        ...registrationCityPayload,
        ...(payload || {}),
        ...(['ZA', 'ZW'].includes(explicitCountryCode)
          ? { registrationSource: 'manual_country_selection' }
          : {}),
      }),
    },
    token,
  );
}

let serviceAreasLoadPromise = null;
export async function loadServiceAreas() {
  if (!serviceAreasLoadPromise) {
    serviceAreasLoadPromise = Promise.race([
      apiFetch('/api/service-areas'),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Service area load timed out')), 3500);
      }),
    ])
      .then((data) => {
        configureServiceAreas(data?.areas || []);
        return data;
      })
      .catch(() => {
        serviceAreasLoadPromise = null;
        return null;
      });
  }
  return serviceAreasLoadPromise;
}

export async function lookupAccountRole(identifier) {
  return apiFetch('/api/users/lookup-role', {
    method: 'POST',
    body: JSON.stringify({ identifier }),
  });
}

export async function resolveAgentInvite(inviteToken) {
  const token = String(inviteToken || '').trim();
  return apiFetch(`/api/agent/invite/${encodeURIComponent(token)}`, {}, undefined);
}

export async function attachAgentReferral(token, inviteToken) {
  return apiFetch('/api/users/agent-referral/attach', {
    method: 'POST',
    body: JSON.stringify({ inviteToken }),
  }, token);
}

export async function getPassengerReferralDashboard(token) {
  return apiFetch('/api/passengers/referrals/me', {}, token);
}

export async function applyPassengerReferral(token, payload) {
  return apiFetch('/api/passengers/referrals/apply', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function getMe(token) {
  return apiFetch('/api/users/me', {}, token);
}

export async function updateMe(token, payload) {
  return apiFetch('/api/users/me', { method: 'PATCH', body: JSON.stringify(payload) }, token);
}

export async function savePassengerLocation(token, location) {
  return apiFetch('/api/users/me/location', {
    method: 'PUT',
    body: JSON.stringify(location || {}),
  }, token);
}

export async function deleteMe(token) {
  return apiFetch('/api/users/me', { method: 'DELETE', body: JSON.stringify({}) }, token);
}

export async function saveUserPushToken(token, pushToken) {
  return apiFetch(
    '/api/users/push-token',
    {
      method: 'POST',
      body: JSON.stringify({ pushToken }),
    },
    token,
  );
}

export async function getDriverMe(token, options = {}) {
  return apiFetch(
    '/api/drivers/me',
    { suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler) },
    token,
  );
}

export async function updateDriverPayoutDetails(token, payload) {
  return apiFetch('/api/drivers/me/payout-details', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }, token);
}

export async function updateDriverKind(token, payload) {
  return apiFetch('/api/drivers/me/kind', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function openDriverSmileCash(token, payload) {
  return apiFetch('/api/drivers/me/smile-cash/open', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function linkDriverSmileCash(token, payload) {
  return apiFetch('/api/drivers/me/smile-cash/link', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function unlinkDriverSmileCash(token) {
  return apiFetch('/api/drivers/me/smile-cash/unlink', {
    method: 'POST',
    body: JSON.stringify({}),
  }, token);
}

export async function listHireVehicles(token) {
  return apiFetch('/api/hire/vehicles', {}, token);
}

export async function browseHireFleet(token, params = {}) {
  const search = new URLSearchParams();
  if (params.q) search.set('q', String(params.q));
  if (params.category) search.set('category', String(params.category));
  const suffix = search.toString() ? `?${search.toString()}` : '';
  return apiFetch(`/api/hire/fleet${suffix}`, {}, token);
}

export async function createHireVehicle(token, payload) {
  return apiFetch('/api/hire/vehicles', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function updateHireVehicle(token, vehicleId, payload) {
  return apiFetch(`/api/hire/vehicles/${encodeURIComponent(vehicleId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }, token);
}

export async function listHireRequests(token) {
  return apiFetch('/api/hire/requests', {}, token);
}

export async function getHireVehicleTypes(token) {
  return apiFetch('/api/hire/vehicle-types', {}, token);
}

export async function getHireFareEstimate(token, params = {}) {
  const query = new URLSearchParams();
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  });
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return apiFetch(`/api/hire/fare-estimate${suffix}`, {}, token);
}

export async function createHireRequest(token, payload) {
  return apiFetch('/api/hire/requests', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function getHireRequest(token, requestId) {
  return apiFetch(`/api/hire/requests/${encodeURIComponent(requestId)}`, {}, token);
}

export async function updateHireRequestOffer(token, requestId, payload) {
  return apiFetch(`/api/hire/requests/${encodeURIComponent(requestId)}/offer`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }, token);
}

export async function cancelHireRequest(token, requestId) {
  return apiFetch(`/api/hire/requests/${encodeURIComponent(requestId)}/cancel`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function listOpenHireRequests(token) {
  return apiFetch('/api/hire/open-requests', {}, token);
}

export async function createHireQuote(token, requestId, payload) {
  return apiFetch(`/api/hire/requests/${encodeURIComponent(requestId)}/quotes`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function acceptPassengerHireOffer(token, requestId, payload) {
  return apiFetch(`/api/hire/requests/${encodeURIComponent(requestId)}/accept-passenger-offer`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function acceptHireQuote(token, quoteId) {
  return apiFetch(`/api/hire/quotes/${encodeURIComponent(quoteId)}/accept`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function declineHireQuote(token, quoteId) {
  return apiFetch(`/api/hire/quotes/${encodeURIComponent(quoteId)}/decline`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function listHireBookings(token) {
  return apiFetch('/api/hire/bookings', {}, token);
}

export async function updateHireBookingStatus(token, bookingId, status) {
  return apiFetch(`/api/hire/bookings/${encodeURIComponent(bookingId)}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  }, token);
}

export async function saveDriverPushToken(token, pushToken) {
  return apiFetch(
    '/api/drivers/push-token',
    {
      method: 'POST',
      body: JSON.stringify({ pushToken }),
    },
    token,
  );
}

export async function saveDriverFcmToken(token, fcmToken) {
  return apiFetch(
    '/api/drivers/fcm-token',
    {
      method: 'POST',
      body: JSON.stringify({ fcmToken }),
    },
    token,
  );
}

export async function getDriverRideRequests(token) {
  return apiFetch('/api/drivers/ride-requests', {}, token);
}

export async function markDriverRideRequestOpened(token, rideRequestId) {
  return apiFetch(`/api/drivers/ride-requests/${rideRequestId}/opened`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function declineDriverRideRequest(token, rideRequestId) {
  return apiFetch(`/api/drivers/ride-requests/${rideRequestId}/decline`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function getDriverPerformance(token) {
  return apiFetch('/api/drivers/performance', {}, token);
}

export async function getDriverRideHistory(token, options = {}) {
  const params = new URLSearchParams();
  if (options.page) params.set('page', String(options.page));
  if (options.limit) params.set('limit', String(options.limit));
  if (options.reviewsOnly) params.set('reviewsOnly', '1');
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return apiFetch(`/api/drivers/history${suffix}`, {}, token);
}

export async function getDriverIncome(token, options = {}) {
  const params = new URLSearchParams();
  if (options.period) params.set('period', String(options.period));
  if (options.offset !== undefined && options.offset !== null) {
    params.set('offset', String(options.offset));
  }
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return apiFetch(`/api/drivers/income${suffix}`, {}, token);
}

export async function setDriverIncomeGoal(token, payload = {}) {
  return apiFetch('/api/drivers/income/goal', {
    method: 'PUT',
    body: JSON.stringify(payload),
  }, token);
}

export async function getDriverWallet(token, options = {}) {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return apiFetch(`/api/drivers/wallet${suffix}`, {}, token);
}

export async function initiateDriverWalletTopup(token, payload) {
  return apiFetch('/api/drivers/wallet/top-ups/initiate', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function verifyDriverWalletTopup(token, reference) {
  return apiFetch('/api/drivers/wallet/top-ups/verify', {
    method: 'POST',
    body: JSON.stringify({ reference }),
  }, token);
}

export async function cashOutDriverWallet(token, payload = {}) {
  return apiFetch('/api/drivers/wallet/cash-outs', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function getDriverDiscountReimbursements(token) {
  return apiFetch('/api/drivers/discount-reimbursements', {}, token);
}

export async function getDriverCurrentRide(token, options = {}) {
  return apiFetch('/api/drivers/current-ride', {
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function markDriverCurrentRideArrived(token, rideRequestId, options = {}) {
  return apiFetch(`/api/drivers/current-ride/${rideRequestId}/arrived`, {
    method: 'PATCH',
    body: JSON.stringify({}),
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function startDriverCurrentRide(token, rideRequestId, options = {}) {
  return apiFetch(`/api/drivers/current-ride/${rideRequestId}/start`, {
    method: 'PATCH',
    body: JSON.stringify({}),
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function verifyDriverRidePin(token, rideRequestId, pin, options = {}) {
  return apiFetch(`/api/drivers/current-ride/${rideRequestId}/verify-pin`, {
    method: 'PATCH',
    body: JSON.stringify({ pin }),
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function advanceDriverCurrentRideStop(token, rideRequestId, options = {}) {
  return apiFetch(`/api/drivers/current-ride/${rideRequestId}/advance-stop`, {
    method: 'PATCH',
    body: JSON.stringify({}),
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function completeDriverCurrentRide(token, rideRequestId, payload = {}, options = {}) {
  return apiFetch(`/api/drivers/current-ride/${rideRequestId}/complete`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function cancelDriverCurrentRide(token, rideRequestId, reason) {
  return apiFetch(`/api/drivers/current-ride/${rideRequestId}/cancel`, {
    method: 'PATCH',
    body: JSON.stringify({ reason: reason || 'Driver cancelled' }),
  }, token);
}

export async function acceptDriverRideRequest(token, rideRequestId) {
  return apiFetch(`/api/drivers/ride-requests/${rideRequestId}/accept`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function getPassengerRideOptions(token, pickupPoint) {
  const params = new URLSearchParams();
  if (Number.isFinite(pickupPoint?.latitude) && Number.isFinite(pickupPoint?.longitude)) {
    params.set('latitude', String(pickupPoint.latitude));
    params.set('longitude', String(pickupPoint.longitude));
  }
  return apiFetch(`/api/passengers/ride-options?${params}`, {}, token);
}

export async function submitPassengerIdentity(token, payload) {
  return apiFetch('/api/passengers/identity', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function openPassengerSmileCash(token, payload) {
  return apiFetch('/api/passengers/payments/smile-cash/open', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function linkPassengerSmileCash(token, payload) {
  return apiFetch('/api/passengers/payments/smile-cash/link', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }, token);
}

export async function getNearbyPassengerDrivers(token, { latitude, longitude, radiusKm = 8 }) {
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    radiusKm: String(radiusKm),
  });
  return apiFetch(`/api/passengers/nearby-drivers?${params.toString()}`, {}, token);
}

export async function getPassengerRideHistory(token, options = {}) {
  const params = new URLSearchParams();
  if (options.page) params.set('page', String(options.page));
  if (options.limit) params.set('limit', String(options.limit));
  if (options.status) params.set('status', String(options.status));
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return apiFetch(`/api/rides/passenger/history${suffix}`, {}, token);
}

export async function getPassengerRideDetails(token, rideRequestId) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/details`, {}, token);
}

export async function getPassengerRideReceipt(token, rideRequestId) {
  const url = getApiUrl(`/api/rides/passenger/${rideRequestId}/receipt`);
  const headers = { Authorization: `Bearer ${token}` };
  const res = await fetch(url, { method: 'GET', headers });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const err = new Error(text || getFriendlyApiErrorMessage(res.status, 'Could not download receipt.'));
    err.status = res.status;
    throw err;
  }
  return text;
}

export async function getPassengerRideReceiptPdf(token, rideRequestId) {
  const url = getApiUrl(`/api/rides/passenger/${rideRequestId}/receipt-pdf`);
  const headers = { Authorization: `Bearer ${token}` };
  const res = await fetch(url, { method: 'GET', headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(text || getFriendlyApiErrorMessage(res.status, 'Could not download receipt PDF.'));
    err.status = res.status;
    throw err;
  }
  return res.arrayBuffer();
}

export async function reportLostItem(token, rideRequestId, payload) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/lost-items`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function submitPassengerDriverRating(token, rideRequestId, payload) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/rate-driver`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function tipDriver(token, rideRequestId, amount) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/tip-driver`, {
    method: 'POST',
    body: JSON.stringify({ amount }),
  }, token);
}

export async function initiatePassengerRideSmilePay(token, rideRequestId, payload = {}) {
  return apiFetch(`/api/passengers/payments/rides/${rideRequestId}/smilepay/initiate`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function choosePassengerRideCashPayment(token, rideRequestId) {
  return apiFetch(`/api/passengers/payments/rides/${rideRequestId}/choose-cash`, {
    method: 'POST',
    body: JSON.stringify({}),
  }, token);
}

export async function verifyPassengerRideSmilePay(token, rideRequestId, reference) {
  return apiFetch(`/api/passengers/payments/rides/${rideRequestId}/smilepay/verify`, {
    method: 'POST',
    body: JSON.stringify({ reference }),
  }, token);
}

export async function validatePassengerDiscount(token, payload) {
  return apiFetch('/api/rides/passenger/validate-discount', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function findNearbyDrivers(token, payload) {
  return apiFetch('/api/rides/passenger/find-driver', { method: 'POST', body: JSON.stringify(payload) }, token);
}

export async function getDirectionsRoute(token, payload, { signal } = {}) {
  return apiFetch('/api/maps/directions', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  }, token);
}

export async function getPlaceAutocomplete(token, payload) {
  return apiFetch('/api/maps/places/autocomplete', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function getPlaceDetails(token, payload) {
  return apiFetch('/api/maps/places/details', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function selectRideDriver(token, rideRequestId, driverUserId) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/select-driver`, {
    method: 'PATCH',
    body: JSON.stringify({ driverUserId }),
  }, token);
}

export async function declineRideDriver(token, rideRequestId, driverUserId) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/decline-driver`, {
    method: 'PATCH',
    body: JSON.stringify({ driverUserId }),
  }, token);
}

export async function getPassengerRideRequestStatus(token, rideRequestId) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/status`, {}, token);
}

export async function getPassengerCurrentRide(token) {
  return apiFetch('/api/rides/passenger/current-ride', {}, token);
}

export async function getRideMessages(token, rideRequestId) {
  return apiFetch(`/api/rides/${rideRequestId}/messages`, {}, token);
}

export async function sendRideMessage(token, rideRequestId, message) {
  return apiFetch(`/api/rides/${rideRequestId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  }, token);
}

export async function sendRidePanicAlert(token, rideRequestId, payload = {}) {
  return apiFetch(`/api/rides/${rideRequestId}/panic-alert`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function getSupportThread(token) {
  return apiFetch('/api/users/support/thread', {}, token);
}

export async function getTawkSupportSession(token) {
  return apiFetch('/api/users/support/tawk/session', {}, token);
}

export async function getSupportMessages(token) {
  return apiFetch('/api/users/support/messages', {}, token);
}

export async function sendSupportMessage(token, payload = {}) {
  const body = typeof payload === 'string'
    ? { message: payload }
    : {
        message: payload?.message || '',
        attachmentUrl: payload?.attachmentUrl || null,
      };
  return apiFetch('/api/users/support/messages', {
    method: 'POST',
    body: JSON.stringify(body),
  }, token);
}

export async function rateSupportAgent(token, payload = {}) {
  return apiFetch('/api/users/support/rating', {
    method: 'POST',
    body: JSON.stringify({
      rating: Number(payload?.rating || 0),
      feedback: payload?.feedback || '',
    }),
  }, token);
}

export async function cancelRideRequest(token, rideRequestId, reason) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/cancel`, {
    method: 'PATCH',
    body: JSON.stringify({ reason: reason || 'Passenger cancelled' }),
  }, token);
}

export async function updateRideFare(token, rideRequestId, amount) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/fare`, {
    method: 'PATCH',
    body: JSON.stringify({ amount }),
  }, token);
}

export async function submitDriverPassengerRating(token, rideRequestId, payload) {
  return apiFetch(`/api/drivers/ride-requests/${rideRequestId}/rate-passenger`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, token);
}

export async function markRideArrived(token, rideRequestId) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/arrived`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function confirmPassengerPickup(token, rideRequestId, options = {}) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/confirm-pickup`, {
    method: 'PATCH',
    body: JSON.stringify({}),
    suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
  }, token);
}

export async function completeRideRequest(token, rideRequestId) {
  return apiFetch(`/api/rides/passenger/${rideRequestId}/complete`, {
    method: 'PATCH',
    body: JSON.stringify({}),
  }, token);
}

export async function getDriverVehicleOptions(token) {
  return apiFetch('/api/drivers/vehicle-options', {}, token);
}

export async function updateDriverAvailability(token, payload) {
  return apiFetch('/api/drivers/availability', { method: 'POST', body: JSON.stringify(payload) }, token);
}

export async function updateDriverLiveLocation(token, payload, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await apiFetch('/api/drivers/live-location', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: controller.signal,
      suppressAuthErrorHandler: true,
    }, token);
  } finally {
    clearTimeout(timeout);
  }
}

export async function issueDriverLocationKey(token, existingKey = null) {
  return apiFetch('/api/drivers/location-key', {
    method: 'POST',
    body: JSON.stringify({ existingKey: String(existingKey || '').trim() || null }),
  }, token);
}

/** Called from the background location task, which has no signed-in session; authenticates with the device key. */
export async function postDriverBackgroundLocation(locationKey, payload) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(getApiUrl('/api/drivers/background-location'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Driver-Location-Key': locationKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  } finally {
    clearTimeout(timeout);
  }
}

export async function submitDriverDocuments(token, payload, options = {}) {
  return apiFetch(
    '/api/drivers/documents',
    {
      method: 'POST',
      body: JSON.stringify(payload),
      suppressAuthErrorHandler: Boolean(options?.suppressAuthErrorHandler),
    },
    token,
  );
}

export async function submitVehicle(token, payload) {
  return apiFetch('/api/drivers/vehicle', { method: 'POST', body: JSON.stringify(payload) }, token);
}

export async function requestPhoneVerificationCode(token, phoneNumber, countryCode, channel = 'whatsapp') {
  return apiFetch('/api/verify-phone/send-code', {
    method: 'POST',
    body: JSON.stringify({ phoneNumber, countryCode, channel }),
  }, token);
}

export async function confirmPhoneVerification(token, phoneNumber, countryCode, code) {
  return apiFetch('/api/verify-phone/confirm', {
    method: 'POST',
    body: JSON.stringify({
      phoneNumber,
      countryCode,
      ...(code !== undefined ? { code } : {}),
    }),
  }, token);
}

export async function uploadFile(token, formData, options = {}) {
  const { suppressAuthErrorHandler = false } = options || {};
  const url = getApiUrl('/api/upload');
  const headers = { Authorization: `Bearer ${token}` };
  let res;
  let data = {};
  try {
    console.log('[api.uploadFile] start', { url });
    res = await fetch(url, { method: 'POST', headers, body: formData });
    data = res.ok ? await res.json().catch(() => ({})) : await res.json().catch(() => ({}));
    console.log('[api.uploadFile] response', {
      url,
      ok: res.ok,
      status: res.status,
      error: data?.error || null,
    });
  } catch (error) {
    console.warn('[api.uploadFile] network failure', {
      url,
      message: error?.message || null,
      name: error?.name || null,
    });
    const err = new Error(getFriendlyUploadErrorMessage(0));
    err.status = 0;
    err.code = 'UPLOAD_NETWORK_ERROR';
    err.cause = error;
    throw err;
  }
  if (!res.ok) {
    let message = getFriendlyUploadErrorMessage(res.status, data?.error);
    const err = new Error(message);
    err.status = res.status;
    err.code = data?.code || null;
    err.restriction = data?.restriction || null;
    if (
      res.status === 401
      || err.code === 'ACCOUNT_RESTRICTED'
      || err.code === 'ACCOUNT_LOGIN_RESTRICTED'
      || err.code === 'ACCOUNT_BLOCKED'
      || err.code === 'ACCOUNT_FLAGGED'
    ) {
      if (authErrorHandler && !suppressAuthErrorHandler) {
        try {
          authErrorHandler(err, data);
        } catch {
          // ignore handler errors
        }
      }
    }
    throw err;
  }
  return data;
}
