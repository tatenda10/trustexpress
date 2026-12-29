import { Router } from 'express';
import { requireAdminAuth } from '../middleware/adminAuth.js';
import { requirePermission } from '../middleware/requirePermission.js';
import { upload, MAX_UPLOAD_MIB } from '../middleware/upload.js';
import { deleteEndUserAccount } from '../lib/account-deletion.js';
import { getUserStore } from '../lib/user-store.js';
import { getDriverProfileImageReview, getPrimaryEmail, getPrimaryPhone, mergePrivateMetadata, normalizeRole } from '../lib/users.js';
import { evaluateVehicleAgainstTiers, loadVehicleTierRules } from '../lib/vehicle-tier-matching.js';
import { query } from '../db/connection.js';
import { getDriverIdentity, getDriverVehicle, normalizeUploadPath } from '../lib/driver-verification-mysql.js';
import { toIsoDateOnly } from '../lib/smile-cash.js';
import { getSaProfileCompliance, getSaVehicleCompliance, isSouthAfricanDriver } from '../lib/sa-driver-compliance.js';
import { getDriverWalletStatus, getDriverWalletSummariesByUserIds, getAdminDriverWalletLedger } from '../lib/driver-wallet.js';
import { getAccountStatusFromUser, getDriverRatingPerformanceSummary } from '../lib/rating-performance.js';
import { listUserRestrictions } from '../lib/account-restrictions.js';
import {
  describeDriverVerification,
  formatExportName,
  formatPhoneAsText,
  sendXlsx,
} from '../lib/xlsx-export.js';

const router = Router();
const DRIVER_ONLINE_STALE_DAYS = 1;
const PROFILE_DOCUMENT_UPLOAD_FIELDS = [
  { name: 'nationalIdFront', maxCount: 1 },
  { name: 'nationalIdBack', maxCount: 1 },
  { name: 'driverLicence', maxCount: 1 },
  { name: 'selfie', maxCount: 1 },
  { name: 'selfieWithIdCard', maxCount: 1 },
];

function normalizeOptionalText(value) {
  const normalized = String(value || '').trim();
  return normalized || null;
}

function runProfileDocumentUpload(req, res) {
  return new Promise((resolve, reject) => {
    upload.fields(PROFILE_DOCUMENT_UPLOAD_FIELDS)(req, res, (err) => {
      if (err) {
        console.log('[POST /api/admin/drivers/:driverId/documents] multer upload failed', {
          driverId: req.params?.driverId || null,
          adminId: req.admin?.id || null,
          contentType: req.headers?.['content-type'] || null,
          contentLength: req.headers?.['content-length'] || null,
          code: err.code || null,
          message: err.message || String(err),
        });
        reject(err);
      } else {
        console.log('[POST /api/admin/drivers/:driverId/documents] multer upload parsed', {
          driverId: req.params?.driverId || null,
          adminId: req.admin?.id || null,
          contentType: req.headers?.['content-type'] || null,
          contentLength: req.headers?.['content-length'] || null,
          bodyKeys: Object.keys(req.body || {}),
          fileFields: Object.fromEntries(
            Object.entries(req.files || {}).map(([field, files]) => [
              field,
              (Array.isArray(files) ? files : []).map((file) => ({
                originalname: file.originalname,
                filename: file.filename,
                size: file.size,
                mimetype: file.mimetype,
                path: file.path,
              })),
            ])
          ),
        });
        resolve();
      }
    });
  });
}

function getUploadedPath(req, fieldName) {
  const file = Array.isArray(req.files?.[fieldName]) ? req.files[fieldName][0] : null;
  return file?.filename ? `/uploads/${file.filename}` : null;
}

function mapIdentityProfileDocs(row) {
  if (!row) return null;
  return {
    nationalIdFrontUrl: normalizeUploadPath(row.national_id_front_url),
    nationalIdBackUrl: normalizeUploadPath(row.national_id_back_url),
    driverLicenceUrl: normalizeUploadPath(row.driver_licence_url),
    selfieUrl: normalizeUploadPath(row.selfie_url),
    selfieWithIdCardUrl: normalizeUploadPath(row.selfie_with_id_card_url),
    nationalIdNumber: row.national_id_number || null,
    driverLicenceNumber: row.driver_licence_number || null,
    dateOfBirth: toIsoDateOnly(row.date_of_birth),
    driverLicenceExpiresAt: toIsoDateOnly(row.driver_licence_expires_at),
    registrationCountryCode: row.registration_country_code || null,
    identityDocumentType: row.identity_document_type || null,
    residentialAddress: row.residential_address || null,
    proofOfAddressUrl: normalizeUploadPath(row.proof_of_address_url),
    prdpNumber: row.prdp_number || null,
    prdpUrl: normalizeUploadPath(row.prdp_url),
    prdpExpiresAt: toIsoDateOnly(row.prdp_expires_at),
    criminalRecordReportUrl: normalizeUploadPath(row.criminal_record_report_url),
    criminalDeclarationAcceptedAt: row.criminal_declaration_accepted_at || null,
    ricaEcaDeclarationAcceptedAt: row.rica_eca_declaration_accepted_at || null,
    operatorAgreementVersion: row.operator_agreement_version || null,
    operatorAgreementAcceptedAt: row.operator_agreement_accepted_at || null,
    operatorAgreementSignature: row.operator_agreement_signature || null,
    operatingLicenceConditionAcceptedAt: row.operating_licence_condition_accepted_at || null,
  };
}

function mapOnlineDriverRow(row) {
  const rideStatus = String(row.ride_status || '');
  const status = rideStatus === 'in_progress'
    ? 'On Trip'
    : ['driver_assigned', 'driver_arrived'].includes(rideStatus)
      ? 'Pickup'
      : 'Available';

  return {
    id: row.driver_user_id,
    name: row.driver_name || 'Driver',
    phoneNumber: row.phone_number || null,
    vehicleTierName: row.vehicle_tier_name || null,
    vehicleLabel: [row.vehicle_make, row.vehicle_model, row.number_plate ? `(${row.number_plate})` : '']
      .filter(Boolean)
      .join(' ')
      .trim() || null,
    status,
    lastSeenAt: row.last_seen_at || null,
    lat: row.current_lat === null ? null : Number(row.current_lat),
    lng: row.current_lng === null ? null : Number(row.current_lng),
    rideRequestId: row.ride_request_id || null,
    ridePublicId: row.public_id || null,
    passengerName: row.passenger_name || null,
    route: row.pickup_label && row.dropoff_label
      ? `${row.pickup_label} -> ${row.dropoff_label}`
      : null,
  };
}

async function loadAllClerkUsers(orderBy = '-created_at') {
  const clerkClient = getUserStore();
  const limit = 100;
  let offset = 0;
  const users = [];

  while (true) {
    const page = await clerkClient.users.getUserList({
      limit,
      offset,
      orderBy,
    });
    const pageUsers = page.data || [];
    if (!pageUsers.length) break;
    users.push(...pageUsers);
    offset += pageUsers.length;
    if (pageUsers.length < limit) break;
  }

  return users;
}

/** Build admin driver row from Clerk user + MySQL identity/vehicle (source of truth for verification). */
function mapDriverFromClerkAndMysql(user, identityRow, vehicleRow) {
  const publicMeta = user.publicMetadata || {};
  const privateMeta = user.privateMetadata || {};
  const hasProfileDocuments = !!(
    identityRow?.national_id_front_url ||
    identityRow?.national_id_back_url ||
    identityRow?.driver_licence_url ||
    identityRow?.selfie_url ||
    identityRow?.selfie_with_id_card_url
  );
  const hasVehicleDocuments = !!(
    vehicleRow?.car_photo_front_url ||
    vehicleRow?.car_photo_rear_url ||
    vehicleRow?.car_photo_urls ||
    vehicleRow?.vehicle_registration_url ||
    vehicleRow?.vehicle_registration_book_url ||
    vehicleRow?.insurance_url ||
    vehicleRow?.zinara_url
  );
  const profile = identityRow
    ? {
        id: `profile_${user.id}`,
        driverKind: identityRow.driver_kind || null,
        status: hasProfileDocuments || identityRow.profile_submitted_at
          ? (identityRow.profile_status || 'pending')
          : 'not_submitted',
        submittedAt: identityRow.profile_submitted_at ? new Date(identityRow.profile_submitted_at).toISOString() : null,
        rejectionReason: identityRow.profile_rejection_reason || null,
        ecocashNumber: identityRow.ecocash_number || null,
        ecocashRegisteredName: identityRow.ecocash_registered_name || null,
        dateOfBirth: toIsoDateOnly(identityRow.date_of_birth),
        gender: identityRow.gender || null,
        smileCashMobile: identityRow.smile_cash_mobile || null,
        smileCashStatus: identityRow.smile_cash_status || null,
        smileCashOpenedAt: identityRow.smile_cash_opened_at
          ? new Date(identityRow.smile_cash_opened_at).toISOString()
          : null,
        hasDocuments: hasProfileDocuments,
        missingRequiredCount: [
          identityRow?.national_id_front_url,
          identityRow?.national_id_back_url,
          identityRow?.driver_licence_url,
          identityRow?.selfie_url,
          identityRow?.selfie_with_id_card_url,
        ].filter((value) => !value).length,
      }
    : null;
  const vehicle = vehicleRow
    ? {
        id: `vehicle_${user.id}`,
        status: vehicleRow.vehicle_status || 'pending',
        submittedAt: vehicleRow.vehicle_submitted_at ? new Date(vehicleRow.vehicle_submitted_at).toISOString() : null,
        make: vehicleRow.make || null,
        model: vehicleRow.model || null,
        numberPlate: vehicleRow.number_plate || null,
        vehicleTierKey: vehicleRow.vehicle_tier_key || null,
        vehicleTierName: vehicleRow.vehicle_tier_name || null,
        rejectionReason: vehicleRow.vehicle_rejection_reason || null,
        hasDocuments: hasVehicleDocuments,
        missingRequiredCount: [
          vehicleRow?.vehicle_registration_book_url || vehicleRow?.vehicle_registration_url,
          vehicleRow?.insurance_url,
          vehicleRow?.zinara_url,
          (() => {
            try {
              const parsed = vehicleRow?.car_photo_urls ? JSON.parse(vehicleRow.car_photo_urls) : [];
              return Array.isArray(parsed) && parsed.filter(Boolean).length >= 3
                ? 'ok'
                : vehicleRow?.car_photo_front_url && vehicleRow?.car_photo_rear_url
                  ? 'ok'
                  : null;
            } catch (_) {
              return vehicleRow?.car_photo_front_url && vehicleRow?.car_photo_rear_url ? 'ok' : null;
            }
          })(),
        ].filter((value) => !value).length,
      }
    : null;

  return {
    id: user.id,
    firstName: user.firstName || null,
    lastName: user.lastName || null,
    fullName: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || null,
    email: getPrimaryEmail(user),
    phoneNumber: privateMeta.phoneNumber || getPrimaryPhone(user) || null,
    registrationCountryCode: identityRow?.registration_country_code
      || user.registrationCountryCode
      || privateMeta.registrationCountryCode
      || publicMeta.registrationCountryCode
      || null,
    createdAt: user.createdAt || null,
    phoneVerified: !!identityRow?.phone_verified_at,
    phoneVerifiedAt: identityRow?.phone_verified_at || null,
    accountStatus: getAccountStatusFromUser(user, 'driver').status,
    accountStatusReason: getAccountStatusFromUser(user, 'driver').isRestricted
      ? privateMeta.ratingRestrictionReason || privateMeta.duplicateAccountReason || null
      : null,
    ratingRestrictionReason: privateMeta.ratingRestrictionReason || null,
    profile,
    profileImageReview: getDriverProfileImageReview(privateMeta, 'driver'),
    vehicle,
    _role: normalizeRole(publicMeta.role),
  };
}

/** Build Clerk-style vehicle object from MySQL row for tier/specs helpers. */
function vehicleRowToMeta(vehicleRow) {
  if (!vehicleRow) return null;
  let carPhotoUrls = [];
  try {
    if (vehicleRow.car_photo_urls) carPhotoUrls = JSON.parse(vehicleRow.car_photo_urls);
  } catch (_) {}
  return {
    carPhotoFrontUrl: vehicleRow.car_photo_front_url,
    carPhotoRearUrl: vehicleRow.car_photo_rear_url,
    carPhotoUrls: Array.isArray(carPhotoUrls) ? carPhotoUrls : [],
    vehicleRegistrationUrl: vehicleRow.vehicle_registration_url,
    vehicleRegistrationBookUrl: vehicleRow.vehicle_registration_book_url,
    insuranceUrl: vehicleRow.insurance_url,
    year: vehicleRow.year,
    color: vehicleRow.color,
    vehicleTierKey: vehicleRow.vehicle_tier_key,
    vehicleTierName: vehicleRow.vehicle_tier_name,
    seatCount: vehicleRow.seat_count,
    doorCount: vehicleRow.door_count,
    vehicleCategory: vehicleRow.vehicle_category,
    hasAirConditioning: !!vehicleRow.has_air_conditioning,
    hasChargingPorts: !!vehicleRow.has_charging_ports,
    hasWifi: !!vehicleRow.has_wifi,
    hasLeatherSeats: !!vehicleRow.has_leather_seats,
    hasLargeLuggageSpace: !!vehicleRow.has_large_luggage_space,
    hasSlidingDoors: !!vehicleRow.has_sliding_doors,
    isHighEnd: !!vehicleRow.is_high_end,
  };
}

function mapVehicleSpecs(vehicle) {
  if (!vehicle) return null;
  return {
    seatCount: vehicle.seatCount ?? null,
    doorCount: vehicle.doorCount ?? null,
    vehicleCategory: vehicle.vehicleCategory || null,
    hasAirConditioning: vehicle.hasAirConditioning === true,
    hasChargingPorts: vehicle.hasChargingPorts === true,
    hasWifi: vehicle.hasWifi === true,
    hasLeatherSeats: vehicle.hasLeatherSeats === true,
    hasLargeLuggageSpace: vehicle.hasLargeLuggageSpace === true,
    hasSlidingDoors: vehicle.hasSlidingDoors === true,
    isHighEnd: vehicle.isHighEnd === true,
  };
}

function mapReferralRow(row) {
  if (!row) return null;
  return {
    agentUserId: row.agent_user_id,
    inviteId: row.invite_id,
    source: row.source || 'agent_deep_link',
    referredAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    linkedAt: row.linked_at ? new Date(row.linked_at).toISOString() : null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    isActive: !!row.is_active && new Date(row.expires_at).getTime() > Date.now(),
    unlinkedAt: row.unlinked_at ? new Date(row.unlinked_at).toISOString() : null,
    unlinkReason: row.unlink_reason || null,
    agent: {
      id: row.agent_user_id,
      fullName: row.full_name || null,
      email: row.email || null,
      phoneNumber: row.phone_number || null,
      employeeCode: row.employee_code || null,
      idNumber: row.id_number || null,
      address: row.address || null,
    },
  };
}

function toDateValue(value) {
  if (!value) return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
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
       COALESCE(NULLIF(currency_code, ''), CASE WHEN country_code = 'ZA' THEN 'ZAR' ELSE 'USD' END) AS currency_code,
       COUNT(CASE WHEN status = 'completed' THEN 1 END) AS completed_rides,
       COALESCE(SUM(CASE
         WHEN status = 'completed' THEN COALESCE(final_estimated_amount, estimated_amount, 0) + COALESCE(tip_amount, 0)
         ELSE 0
       END), 0) AS total_trip_value,
       MAX(CASE WHEN status = 'completed' THEN COALESCE(completed_at, started_at, assigned_at, requested_at) END) AS last_completed_at
     FROM ride_requests
     WHERE driver_user_id IN (${placeholders})
     GROUP BY driver_user_id, COALESCE(NULLIF(currency_code, ''), CASE WHEN country_code = 'ZA' THEN 'ZAR' ELSE 'USD' END)`,
    normalizedIds
  );

  const stats = new Map();
  for (const row of rows) {
    const current = stats.get(row.driver_user_id) || {
      completedRides: 0,
      totalTripValue: 0,
      totalTripValueByCurrency: {},
      lastCompletedAt: null,
    };
    const currencyCode = String(row.currency_code || 'USD').toUpperCase();
    const tripValue = Number(row.total_trip_value || 0);
    current.completedRides += Number(row.completed_rides || 0);
    current.totalTripValue += tripValue;
    current.totalTripValueByCurrency[currencyCode] = Number(current.totalTripValueByCurrency[currencyCode] || 0) + tripValue;
    if (!current.lastCompletedAt || new Date(row.last_completed_at || 0) > new Date(current.lastCompletedAt || 0)) {
      current.lastCompletedAt = row.last_completed_at || current.lastCompletedAt;
    }
    stats.set(row.driver_user_id, current);
  }
  return stats;
}

function applyDriverRideStats(driver, statsMap) {
  const stats = statsMap.get(driver.id);
  return {
    ...driver,
    completedRides: Number(stats?.completedRides || 0),
    totalTripValue: Number(stats?.totalTripValue || 0),
    totalTripValueByCurrency: stats?.totalTripValueByCurrency || {},
    lastCompletedAt: stats?.lastCompletedAt || null,
  };
}

function deriveVerificationBucket(item) {
  const profileStatus = item.profile?.status || null;
  const vehicleStatus = item.vehicle?.status || null;
  const profileImageReviewStatus = item.profileImageReview?.status || null;
  const hasIncomingProfile = profileStatus === 'pending' && !!item.profile?.submittedAt && !!item.profile?.hasDocuments;
  const hasIncomingVehicle = vehicleStatus === 'pending' && !!item.vehicle?.submittedAt && !!item.vehicle?.hasDocuments;
  const hasIncomingProfileImage = profileImageReviewStatus === 'pending' && !!item.profileImageReview?.pendingImageUrl;
  const hasApprovedProfile = profileStatus === 'approved' && !!item.profile?.hasDocuments;
  const hasApprovedVehicle = vehicleStatus === 'approved' && !!item.vehicle?.hasDocuments;
  const hasIncoming = hasIncomingProfile || hasIncomingVehicle || hasIncomingProfileImage;
  const isVerified = hasApprovedProfile || hasApprovedVehicle;

  if (hasIncoming) return 'incoming';
  if (isVerified) return 'verified';
  return 'all';
}

function deriveVerificationType(item) {
  const profileStatus = item.profile?.status || null;
  const vehicleStatus = item.vehicle?.status || null;
  const profileImageReviewStatus = item.profileImageReview?.status || null;
  const hasIncomingProfile = profileStatus === 'pending' && !!item.profile?.submittedAt && !!item.profile?.hasDocuments;
  const hasIncomingVehicle = vehicleStatus === 'pending' && !!item.vehicle?.submittedAt && !!item.vehicle?.hasDocuments;
  const hasIncomingProfileImage = profileImageReviewStatus === 'pending' && !!item.profileImageReview?.pendingImageUrl;
  const hasApprovedProfile = profileStatus === 'approved' && !!item.profile?.hasDocuments;
  const hasApprovedVehicle = vehicleStatus === 'approved' && !!item.vehicle?.hasDocuments;

  if (hasIncomingProfileImage) {
    return 'profile_image';
  }

  if (hasIncomingVehicle || hasApprovedVehicle) {
    return 'vehicle';
  }

  if (hasIncomingProfile || hasApprovedProfile) {
    return 'identity';
  }

  return 'identity';
}

function toDriverExportRows(drivers) {
  return drivers.map((driver) => {
    const verification = describeDriverVerification(driver);
    return {
      name: formatExportName(driver),
      phoneNumber: formatPhoneAsText(driver.phoneNumber),
      verificationStatus: verification.verificationStatus,
      identityStatus: verification.identityStatus,
      vehicleStatus: verification.vehicleStatus,
      details: verification.details,
    };
  });
}

router.get('/', requireAdminAuth, requirePermission('drivers.read'), async (req, res) => {
  try {
    const search = String(req.query.search || '').trim().toLowerCase();
    const verificationStatus = String(req.query.verificationStatus || 'all').toLowerCase();
    const verificationBucket = String(req.query.verificationBucket || 'all').toLowerCase();
    const verificationType = String(req.query.verificationType || 'all').toLowerCase();
    const countryCode = String(req.query.countryCode || 'all').trim().toUpperCase();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 20, 1), 100);
    const sortBy = String(req.query.sortBy || 'createdAt');
    const sortOrder = String(req.query.sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

    const clerkUsers = await loadAllClerkUsers('-created_at');
    const users = clerkUsers.filter((u) => normalizeRole(u.publicMetadata?.role) === 'driver');
    const driverIds = users.map((u) => u.id);
    const identityByUser = new Map();
    const vehicleByUser = new Map();
    if (driverIds.length > 0) {
      const placeholders = driverIds.map(() => '?').join(',');
      const [identityRows, vehicleRows] = await Promise.all([
        query(`SELECT * FROM driver_identity WHERE driver_user_id IN (${placeholders})`, driverIds),
        query(`SELECT * FROM driver_vehicle WHERE driver_user_id IN (${placeholders})`, driverIds),
      ]);
      identityRows.forEach((r) => identityByUser.set(r.driver_user_id, r));
      vehicleRows.forEach((r) => vehicleByUser.set(r.driver_user_id, r));
    }

    const driverRideStats = await loadDriverRideStats(driverIds);
    let drivers = users.map((user) => applyDriverRideStats(
      mapDriverFromClerkAndMysql(user, identityByUser.get(user.id) || null, vehicleByUser.get(user.id) || null),
      driverRideStats
    ));

    if (countryCode === 'ZA') {
      drivers = drivers.filter((item) => item.registrationCountryCode === 'ZA');
    } else if (countryCode === 'ZW') {
      drivers = drivers.filter((item) => item.registrationCountryCode !== 'ZA');
    }

    if (search) {
      drivers = drivers.filter((item) => {
        const haystack = [
          item.id,
          item.email,
          item.phoneNumber,
          item.firstName,
          item.lastName,
          item.fullName,
          item.vehicle?.make,
          item.vehicle?.model,
          item.vehicle?.numberPlate,
          item.vehicle?.vehicleTierName,
          item.profile?.driverKind,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(search);
      });
    }

    if (['pending', 'approved', 'rejected'].includes(verificationStatus)) {
      drivers = drivers.filter((item) => item.profile?.status === verificationStatus || item.vehicle?.status === verificationStatus);
    }

    if (['incoming', 'verified', 'all'].includes(verificationBucket) && verificationBucket !== 'all') {
      drivers = drivers.filter((item) => deriveVerificationBucket(item) === verificationBucket);
    }

    if (['identity', 'vehicle', 'profile_image'].includes(verificationType)) {
      drivers = drivers.filter((item) => deriveVerificationType(item) === verificationType);
    }

    const driverKindFilter = String(req.query.driverKind || 'all').toLowerCase();
    if (driverKindFilter === 'truck') {
      drivers = drivers.filter((item) => String(item.profile?.driverKind || '').toLowerCase() === 'truck');
    } else if (driverKindFilter === 'standard') {
      drivers = drivers.filter((item) => String(item.profile?.driverKind || '').toLowerCase() !== 'truck');
    }

    const sortDirection = sortOrder === 'asc' ? 1 : -1;
    drivers.sort((a, b) => {
      let left = '';
      let right = '';

      if (sortBy === 'email') {
        left = String(a.email || '').toLowerCase();
        right = String(b.email || '').toLowerCase();
      } else if (sortBy === 'profileStatus') {
        left = String(a.profile?.status || '').toLowerCase();
        right = String(b.profile?.status || '').toLowerCase();
      } else if (sortBy === 'vehicleStatus') {
        left = String(a.vehicle?.status || '').toLowerCase();
        right = String(b.vehicle?.status || '').toLowerCase();
      } else if (sortBy === 'completedRides') {
        left = Number(a.completedRides || 0);
        right = Number(b.completedRides || 0);
      } else if (sortBy === 'totalTripValue') {
        left = Number(a.totalTripValue || 0);
        right = Number(b.totalTripValue || 0);
      } else {
        left = toDateValue(a.createdAt);
        right = toDateValue(b.createdAt);
      }

      if (left < right) return -1 * sortDirection;
      if (left > right) return 1 * sortDirection;
      return 0;
    });

    const total = drivers.length;
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;
    const pagedDrivers = drivers.slice(start, start + pageSize);

    const walletByUserId = await getDriverWalletSummariesByUserIds(pagedDrivers.map((item) => item.id));
    const payload = pagedDrivers.map(({ _role, ...rest }) => ({
      ...rest,
      wallet: walletByUserId.get(rest.id) || null,
    }));

    return res.json({
      drivers: payload,
      count: payload.length,
      total,
      page: safePage,
      pageSize,
      totalPages,
    });
  } catch (err) {
    console.error('GET /api/admin/drivers', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

async function exportDriversWorkbook(req, res) {
  try {
    const search = String(req.query.search || '').trim().toLowerCase();
    const verificationStatus = String(req.query.verificationStatus || 'all').toLowerCase();
    const countryCode = String(req.query.countryCode || 'all').trim().toUpperCase();

    const clerkUsers = await loadAllClerkUsers('-created_at');
    const users = clerkUsers.filter((u) => normalizeRole(u.publicMetadata?.role) === 'driver');
    const driverIds = users.map((u) => u.id);
    const identityByUser = new Map();
    const vehicleByUser = new Map();
    if (driverIds.length > 0) {
      const placeholders = driverIds.map(() => '?').join(',');
      const [identityRows, vehicleRows] = await Promise.all([
        query(`SELECT * FROM driver_identity WHERE driver_user_id IN (${placeholders})`, driverIds),
        query(`SELECT * FROM driver_vehicle WHERE driver_user_id IN (${placeholders})`, driverIds),
      ]);
      identityRows.forEach((r) => identityByUser.set(r.driver_user_id, r));
      vehicleRows.forEach((r) => vehicleByUser.set(r.driver_user_id, r));
    }

    let drivers = users.map((user) =>
      mapDriverFromClerkAndMysql(user, identityByUser.get(user.id) || null, vehicleByUser.get(user.id) || null)
    );

    if (countryCode === 'ZA') {
      drivers = drivers.filter((item) => item.registrationCountryCode === 'ZA');
    } else if (countryCode === 'ZW') {
      drivers = drivers.filter((item) => item.registrationCountryCode !== 'ZA');
    }

    if (search) {
      drivers = drivers.filter((item) => {
        const haystack = [
          item.id,
          item.email,
          item.phoneNumber,
          item.firstName,
          item.lastName,
          item.fullName,
          item.vehicle?.make,
          item.vehicle?.model,
          item.vehicle?.numberPlate,
          item.vehicle?.vehicleTierName,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(search);
      });
    }

    if (['pending', 'approved', 'rejected'].includes(verificationStatus)) {
      drivers = drivers.filter((item) => item.profile?.status === verificationStatus || item.vehicle?.status === verificationStatus);
    }

    const payload = drivers.map(({ _role, ...rest }) => rest);
    return sendXlsx(res, {
      filename: `drivers_export_${Date.now()}.xlsx`,
      sheetName: 'Drivers',
      columns: [
        { key: 'name', header: 'Name', width: 28 },
        { key: 'phoneNumber', header: 'Phone Number', width: 22, text: true },
        { key: 'verificationStatus', header: 'Verification Status', width: 32 },
        { key: 'identityStatus', header: 'Identity', width: 18 },
        { key: 'vehicleStatus', header: 'Vehicle', width: 18 },
        { key: 'details', header: 'Details', width: 48 },
      ],
      rows: toDriverExportRows(payload),
    });
  } catch (err) {
    console.error('GET /api/admin/drivers/export', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

router.get('/export.xlsx', requireAdminAuth, requirePermission('drivers.read'), exportDriversWorkbook);
router.get('/export.csv', requireAdminAuth, requirePermission('drivers.read'), exportDriversWorkbook);

router.get('/online', requireAdminAuth, requirePermission('drivers.read'), async (req, res) => {
  try {
    const search = String(req.query.search || '').trim().toLowerCase();
    const countryCode = String(req.query.countryCode || 'all').trim().toUpperCase();
    const countryClause = countryCode === 'ZA'
      ? `AND u.registration_country_code = 'ZA'`
      : countryCode === 'ZW'
        ? `AND COALESCE(u.registration_country_code, 'ZW') <> 'ZA'`
        : '';
    const rows = await query(
      `SELECT
         da.driver_user_id,
         da.driver_name,
         da.phone_number,
         da.vehicle_tier_name,
         da.vehicle_make,
         da.vehicle_model,
         da.number_plate,
         da.current_lat,
         da.current_lng,
         da.last_seen_at,
         da.is_online,
         rr.id AS ride_request_id,
         rr.public_id,
         rr.passenger_name,
         rr.pickup_label,
         rr.dropoff_label,
         rr.status AS ride_status
       FROM driver_availability da
       LEFT JOIN users u ON BINARY u.clerk_user_id = BINARY da.driver_user_id
       LEFT JOIN ride_requests rr
         ON rr.driver_user_id = da.driver_user_id
        AND rr.status IN ('driver_assigned', 'driver_arrived', 'in_progress')
       WHERE da.is_online = 1
         AND da.last_seen_at >= (CURRENT_TIMESTAMP - INTERVAL ${DRIVER_ONLINE_STALE_DAYS} DAY)
         ${countryClause}
       ORDER BY da.driver_name ASC, da.updated_at DESC`
    );

    let drivers = rows.map(mapOnlineDriverRow);
    if (search) {
      drivers = drivers.filter((driver) => {
        const haystack = [
          driver.id,
          driver.name,
          driver.phoneNumber,
          driver.vehicleTierName,
          driver.vehicleLabel,
          driver.status,
          driver.passengerName,
          driver.route,
          driver.ridePublicId,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(search);
      });
    }

    const summary = {
      total: drivers.length,
      available: drivers.filter((driver) => driver.status === 'Available').length,
      pickup: drivers.filter((driver) => driver.status === 'Pickup').length,
      onTrip: drivers.filter((driver) => driver.status === 'On Trip').length,
    };

    return res.json({
      drivers,
      summary,
      refreshedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('GET /api/admin/drivers/online', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/inactive', requireAdminAuth, requirePermission('drivers.read'), async (req, res) => {
  try {
    const days = Math.max(1, Math.min(Number(req.query?.days) || 30, 3650));
    const page = Math.max(1, Number(req.query?.page) || 1);
    const pageSize = Math.max(10, Math.min(Number(req.query?.pageSize) || 50, 200));
    const offset = (page - 1) * pageSize;
    const search = String(req.query?.search || '').trim();
    const countryCode = String(req.query?.countryCode || 'ALL').trim().toUpperCase();
    const params = [];
    const where = [
      `u.role = 'driver'`,
      `(u.last_sign_in_at IS NULL OR u.last_sign_in_at < CURRENT_TIMESTAMP - INTERVAL ${days} DAY)`,
    ];

    if (['ZW', 'ZA'].includes(countryCode)) {
      where.push(`COALESCE(di.registration_country_code, 'ZW') = ?`);
      params.push(countryCode);
    }

    if (search) {
      where.push(`(
        u.clerk_user_id LIKE ?
        OR u.email LIKE ?
        OR u.phone_number LIKE ?
        OR CONCAT_WS(' ', u.first_name, u.last_name) LIKE ?
      )`);
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }

    const joins = `
      LEFT JOIN driver_identity di ON di.driver_user_id = u.clerk_user_id
      LEFT JOIN driver_vehicle dv ON dv.driver_user_id = u.clerk_user_id`;
    const whereSql = `WHERE ${where.join(' AND ')}`;

    const [rows, countRows] = await Promise.all([
      query(
        `SELECT
           u.clerk_user_id AS driver_id,
           u.first_name,
           u.last_name,
           u.email,
           u.phone_number,
           u.created_at,
           u.last_sign_in_at,
           COALESCE(di.registration_country_code, 'ZW') AS registration_country_code,
           COALESCE(di.profile_status, 'not_submitted') AS profile_status,
           COALESCE(dv.vehicle_status, 'not_submitted') AS vehicle_status,
           CASE
             WHEN u.last_sign_in_at IS NULL THEN NULL
             ELSE TIMESTAMPDIFF(DAY, u.last_sign_in_at, CURRENT_TIMESTAMP)
           END AS inactive_days
         FROM users u
         ${joins}
         ${whereSql}
         ORDER BY u.last_sign_in_at IS NULL DESC, u.last_sign_in_at ASC, u.created_at ASC
         LIMIT ${pageSize} OFFSET ${offset}`,
        params
      ),
      query(
        `SELECT
           COUNT(*) AS total,
           SUM(u.last_sign_in_at IS NULL) AS never_logged_in,
           SUM(u.last_sign_in_at IS NOT NULL) AS previously_logged_in,
           SUM(COALESCE(di.profile_status, 'not_submitted') = 'approved') AS approved
         FROM users u
         ${joins}
         ${whereSql}`,
        params
      ),
    ]);

    const summary = countRows[0] || {};
    const total = Number(summary.total || 0);
    return res.json({
      drivers: rows.map((row) => ({
        id: row.driver_id,
        firstName: row.first_name || null,
        lastName: row.last_name || null,
        fullName: [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || null,
        email: row.email || null,
        phoneNumber: row.phone_number || null,
        registrationCountryCode: row.registration_country_code || 'ZW',
        profileStatus: row.profile_status || 'not_submitted',
        vehicleStatus: row.vehicle_status || 'not_submitted',
        joinedAt: row.created_at || null,
        lastSignInAt: row.last_sign_in_at || null,
        inactiveDays: row.inactive_days === null ? null : Number(row.inactive_days),
      })),
      summary: {
        total,
        neverLoggedIn: Number(summary.never_logged_in || 0),
        previouslyLoggedIn: Number(summary.previously_logged_in || 0),
        approved: Number(summary.approved || 0),
      },
      days,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    });
  } catch (err) {
    console.error('GET /api/admin/drivers/inactive', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:driverId', requireAdminAuth, requirePermission('drivers.read'), async (req, res) => {
  try {
    const clerkClient = getUserStore();
    const user = await clerkClient.users.getUser(req.params.driverId);
    if (normalizeRole(user.publicMetadata?.role) !== 'driver') {
      return res.status(404).json({ error: 'Driver not found' });
    }

    const [identityRow, vehicleRow, tripRows, referralRows] = await Promise.all([
      getDriverIdentity(user.id),
      getDriverVehicle(user.id),
      query(
        `SELECT
           id,
           public_id,
           passenger_user_id,
           passenger_name,
           pickup_label,
           dropoff_label,
           requested_tier_name,
           status,
           estimated_amount,
           estimated_distance_km,
           estimated_minutes,
           actual_distance_km,
           actual_minutes,
           passenger_driver_rating,
           passenger_driver_review,
           passenger_driver_feedback_tags,
           requested_at,
           assigned_at,
           completed_at,
           cancelled_at
         FROM ride_requests
         WHERE driver_user_id = ?
         ORDER BY requested_at DESC
         LIMIT 50`,
        [user.id]
      ),
      query(
        `SELECT
           r.agent_user_id,
           r.invite_id,
           r.source,
           r.linked_at,
           r.expires_at,
           r.is_active,
           r.unlinked_at,
           r.unlink_reason,
           r.metadata_cleared_at,
           r.created_at,
           a.full_name,
           a.email,
           a.phone_number,
           a.employee_code,
           a.id_number,
           a.address
         FROM agent_driver_referrals r
         JOIN agent_users a ON a.id = r.agent_user_id
         WHERE r.driver_user_id = ?
         LIMIT 1`,
        [user.id]
      ),
    ]);

    const mapped = mapDriverFromClerkAndMysql(user, identityRow, vehicleRow);
    mapped.activeRestrictions = (await listUserRestrictions(user.id).catch(() => []))
      .filter((restriction) => restriction.status === 'active');

    const profileDocs = mapIdentityProfileDocs(identityRow);

    const vehicleMeta = vehicleRowToMeta(vehicleRow);
    const vehicleDocs = vehicleRow
      ? {
          carPhotoFrontUrl: normalizeUploadPath(vehicleRow.car_photo_front_url),
          carPhotoRearUrl: normalizeUploadPath(vehicleRow.car_photo_rear_url),
          carPhotoUrls: (() => {
            try {
              return vehicleRow.car_photo_urls
                ? JSON.parse(vehicleRow.car_photo_urls).map((value) => normalizeUploadPath(value)).filter(Boolean)
                : [];
            } catch (_) {
              return [];
            }
          })(),
          vehicleRegistrationUrl: normalizeUploadPath(vehicleRow.vehicle_registration_url),
          vehicleRegistrationBookUrl: normalizeUploadPath(vehicleRow.vehicle_registration_book_url),
          insuranceUrl: normalizeUploadPath(vehicleRow.insurance_url),
          zinaraUrl: normalizeUploadPath(vehicleRow.zinara_url),
          firstRegisteredAt: toIsoDateOnly(vehicleRow.first_registered_at),
          operatingLicenceNumber: vehicleRow.operating_licence_number || null,
          operatingLicenceUrl: normalizeUploadPath(vehicleRow.operating_licence_url),
          operatingLicenceExpiresAt: toIsoDateOnly(vehicleRow.operating_licence_expires_at),
          operatorLegalName: vehicleRow.operator_legal_name || null,
          operatorBusinessAddress: vehicleRow.operator_business_address || null,
          panicDeviceProofUrl: normalizeUploadPath(vehicleRow.panic_device_proof_url),
          vehicleMarkingLeftUrl: normalizeUploadPath(vehicleRow.vehicle_marking_left_url),
          vehicleMarkingRightUrl: normalizeUploadPath(vehicleRow.vehicle_marking_right_url),
          year: vehicleRow.year || null,
          color: vehicleRow.color || null,
          vehicleTierKey: vehicleRow.vehicle_tier_key || null,
          vehicleTierName: vehicleRow.vehicle_tier_name || null,
        }
      : null;

    const vehicleSpecs = mapVehicleSpecs(vehicleMeta);
    const tierRules = vehicleMeta ? await loadVehicleTierRules() : [];
    const tierAssessment = vehicleMeta ? evaluateVehicleAgainstTiers(vehicleMeta, tierRules) : null;
    const trips = (tripRows || []).map((row) => ({
      id: row.id,
      publicId: row.public_id,
      passengerUserId: row.passenger_user_id,
      passengerName: row.passenger_name || null,
      pickupLabel: row.pickup_label,
      dropoffLabel: row.dropoff_label,
      requestedTierName: row.requested_tier_name || null,
      status: row.status,
      estimatedAmount: row.estimated_amount === null ? null : Number(row.estimated_amount),
      estimatedDistanceKm: row.estimated_distance_km === null ? null : Number(row.estimated_distance_km),
      estimatedMinutes: row.estimated_minutes === null ? null : Number(row.estimated_minutes),
      actualDistanceKm: row.actual_distance_km === null ? null : Number(row.actual_distance_km),
      actualMinutes: row.actual_minutes === null ? null : Number(row.actual_minutes),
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
      requestedAt: row.requested_at ? new Date(row.requested_at).toISOString() : null,
      assignedAt: row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
      cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    }));
    const reviews = trips
      .filter((trip) => trip.passengerDriverRating !== null || trip.passengerDriverReview)
      .map((trip) => ({
        rideId: trip.id,
        ridePublicId: trip.publicId,
        passengerName: trip.passengerName,
        rating: trip.passengerDriverRating,
        review: trip.passengerDriverReview,
        completedAt: trip.completedAt,
        pickupLabel: trip.pickupLabel,
        dropoffLabel: trip.dropoffLabel,
      }));

    const referral = mapReferralRow(referralRows?.[0] || null);
    const [wallet, walletLedger, ratingPerformance] = await Promise.all([
      getDriverWalletStatus(user.id),
      getAdminDriverWalletLedger({ driverUserId: user.id, limit: 30 }).catch(() => null),
      getDriverRatingPerformanceSummary(user.id).catch(() => null),
    ]);

    const { _role, ...driver } = mapped;
    const responseDriver = {
      ...driver,
      profileDocs,
      vehicleDocs,
      vehicleSpecs,
      tierAssessment,
      trips,
      reviews,
      referral,
      wallet,
      walletTransactions: walletLedger?.transactions || [],
      walletSummary: walletLedger?.summary || null,
      ratingPerformance,
    };

    console.log('[GET /api/admin/drivers/:driverId] document payload only - this is NOT an upload submit', {
      driverId: user.id,
      adminId: req.admin?.id || null,
      adminEmail: req.admin?.email || null,
      profileDocs,
      vehicleDocs,
      profileStatus: responseDriver?.profile?.status || null,
      vehicleStatus: responseDriver?.vehicle?.status || null,
    });

    return res.json({ driver: responseDriver });
  } catch (err) {
    console.error('GET /api/admin/drivers/:driverId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post(
  '/:driverId/documents',
  requireAdminAuth,
  requirePermission('verification.review'),
  async (req, res) => {
    try {
      console.log('[POST /api/admin/drivers/:driverId/documents] request received', {
        driverId: req.params?.driverId || null,
        adminId: req.admin?.id || null,
        adminEmail: req.admin?.email || null,
        contentType: req.headers?.['content-type'] || null,
        contentLength: req.headers?.['content-length'] || null,
        method: req.method,
        url: req.originalUrl || req.url,
      });
      await runProfileDocumentUpload(req, res);

      const driverId = String(req.params.driverId || '').trim();
      if (!driverId) {
        return res.status(400).json({ error: 'Invalid driver id' });
      }

      const uploaded = {
        nationalIdFrontUrl: getUploadedPath(req, 'nationalIdFront'),
        nationalIdBackUrl: getUploadedPath(req, 'nationalIdBack'),
        driverLicenceUrl: getUploadedPath(req, 'driverLicence'),
        selfieUrl: getUploadedPath(req, 'selfie'),
        selfieWithIdCardUrl: getUploadedPath(req, 'selfieWithIdCard'),
      };
      const nationalIdNumber = normalizeOptionalText(req.body?.nationalIdNumber);
      const driverLicenceNumber = normalizeOptionalText(req.body?.driverLicenceNumber);
      const dateOfBirth = toIsoDateOnly(req.body?.dateOfBirth);
      const driverLicenceExpiresAt = toIsoDateOnly(req.body?.driverLicenceExpiresAt);
      const hasUpload = Object.values(uploaded).some(Boolean);
      const hasNumberUpdate = !!(nationalIdNumber || driverLicenceNumber || dateOfBirth || driverLicenceExpiresAt);

      console.log('[POST /api/admin/drivers/:driverId/documents] received payload', {
        driverId,
        bodyKeys: Object.keys(req.body || {}),
        uploaded,
        hasNationalIdNumber: !!nationalIdNumber,
        hasDriverLicenceNumber: !!driverLicenceNumber,
        dateOfBirth: dateOfBirth || null,
        driverLicenceExpiresAt: driverLicenceExpiresAt || null,
      });

      if (!hasUpload && !hasNumberUpdate) {
        return res.status(400).json({ error: 'Upload at least one document or enter an ID/licence number' });
      }

      const clerkClient = getUserStore();
      const user = await clerkClient.users.getUser(driverId);
      if (normalizeRole(user.publicMetadata?.role) !== 'driver') {
        return res.status(404).json({ error: 'Driver not found' });
      }

      if (nationalIdNumber) {
        const [duplicate] = await query(
          `SELECT driver_user_id
           FROM driver_identity
           WHERE national_id_number = ? AND driver_user_id <> ?
           LIMIT 1`,
          [nationalIdNumber, driverId]
        );
        if (duplicate) {
          return res.status(409).json({ error: 'National ID number is already used by another driver' });
        }
      }

      if (driverLicenceNumber) {
        const [duplicate] = await query(
          `SELECT driver_user_id
           FROM driver_identity
           WHERE driver_licence_number = ? AND driver_user_id <> ?
           LIMIT 1`,
          [driverLicenceNumber, driverId]
        );
        if (duplicate) {
          return res.status(409).json({ error: 'Driver licence number is already used by another driver' });
        }
      }

      const existing = await getDriverIdentity(driverId);
      const nextDocs = {
        nationalIdFrontUrl: uploaded.nationalIdFrontUrl || normalizeUploadPath(existing?.national_id_front_url),
        nationalIdBackUrl: uploaded.nationalIdBackUrl || normalizeUploadPath(existing?.national_id_back_url),
        driverLicenceUrl: uploaded.driverLicenceUrl || normalizeUploadPath(existing?.driver_licence_url),
        selfieUrl: uploaded.selfieUrl || normalizeUploadPath(existing?.selfie_url),
        selfieWithIdCardUrl: uploaded.selfieWithIdCardUrl || normalizeUploadPath(existing?.selfie_with_id_card_url),
        nationalIdNumber: nationalIdNumber || existing?.national_id_number || null,
        driverLicenceNumber: driverLicenceNumber || existing?.driver_licence_number || null,
        dateOfBirth: dateOfBirth || toIsoDateOnly(existing?.date_of_birth) || null,
        driverLicenceExpiresAt: driverLicenceExpiresAt || toIsoDateOnly(existing?.driver_licence_expires_at) || null,
      };
      const isComplete = !!(
        nextDocs.nationalIdFrontUrl &&
        nextDocs.nationalIdBackUrl &&
        nextDocs.driverLicenceUrl &&
        nextDocs.selfieUrl &&
        nextDocs.selfieWithIdCardUrl &&
        nextDocs.nationalIdNumber &&
        nextDocs.driverLicenceNumber &&
        nextDocs.dateOfBirth &&
        nextDocs.driverLicenceExpiresAt
      );
      const nextStatus = isComplete ? 'pending' : (existing?.profile_status || 'pending');
      console.log('[POST /api/admin/drivers/:driverId/documents] resolved next docs', {
        driverId,
        nextDocs,
        isComplete,
        nextStatus,
        existingStatus: existing?.profile_status || null,
      });

      await query(
        `INSERT INTO driver_identity (
           driver_user_id,
           national_id_front_url,
           national_id_back_url,
           driver_licence_url,
           selfie_url,
           selfie_with_id_card_url,
           national_id_number,
           driver_licence_number,
           date_of_birth,
           driver_licence_expires_at,
           profile_status,
           profile_submitted_at,
           profile_rejection_reason,
           profile_can_resubmit
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, NULL, 1)
         ON DUPLICATE KEY UPDATE
           national_id_front_url = VALUES(national_id_front_url),
           national_id_back_url = VALUES(national_id_back_url),
           driver_licence_url = VALUES(driver_licence_url),
           selfie_url = VALUES(selfie_url),
           selfie_with_id_card_url = VALUES(selfie_with_id_card_url),
           national_id_number = VALUES(national_id_number),
           driver_licence_number = VALUES(driver_licence_number),
           date_of_birth = VALUES(date_of_birth),
           driver_licence_expires_at = VALUES(driver_licence_expires_at),
           profile_status = VALUES(profile_status),
           profile_submitted_at = CURRENT_TIMESTAMP,
           profile_reviewed_at = NULL,
           profile_rejection_reason = NULL,
           profile_can_resubmit = 1,
           updated_at = CURRENT_TIMESTAMP`,
        [
          driverId,
          nextDocs.nationalIdFrontUrl,
          nextDocs.nationalIdBackUrl,
          nextDocs.driverLicenceUrl,
          nextDocs.selfieUrl,
          nextDocs.selfieWithIdCardUrl,
          nextDocs.nationalIdNumber,
          nextDocs.driverLicenceNumber,
          nextDocs.dateOfBirth,
          nextDocs.driverLicenceExpiresAt,
          nextStatus,
        ]
      );

      const refreshed = await getDriverIdentity(driverId);
      console.log('[POST /api/admin/drivers/:driverId/documents] saved row', {
        driverId,
        profileDocs: mapIdentityProfileDocs(refreshed),
        profileStatus: refreshed?.profile_status || null,
        submittedAt: refreshed?.profile_submitted_at || null,
      });
      return res.json({
        ok: true,
        complete: isComplete,
        profileStatus: refreshed?.profile_status || nextStatus,
        profileDocs: mapIdentityProfileDocs(refreshed),
      });
    } catch (err) {
      console.error('POST /api/admin/drivers/:driverId/documents', err);
      if (err?.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: 'National ID or driver licence number is already used by another driver' });
      }
      if (err?.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `One of the files is too large. Maximum is ${MAX_UPLOAD_MIB} MiB per file.` });
      }
      const message = err?.message || 'Server error';
      const status = message.includes('Unsupported file type') ? 400 : 500;
      return res.status(status).json({ error: status === 400 ? message : 'Server error' });
    }
  }
);

function collectVehiclePhotoCandidates(vehicleRow) {
  const candidates = [];
  const pushUnique = (value) => {
    const normalized = normalizeUploadPath(value);
    if (!normalized) return;
    if (candidates.some((item) => item === normalized)) return;
    candidates.push(normalized);
  };

  pushUnique(vehicleRow?.car_photo_front_url);
  pushUnique(vehicleRow?.car_photo_rear_url);
  try {
    const parsed = vehicleRow?.car_photo_urls ? JSON.parse(vehicleRow.car_photo_urls) : [];
    if (Array.isArray(parsed)) {
      parsed.forEach((item) => pushUnique(item));
    }
  } catch {
    // ignore invalid JSON
  }
  return candidates;
}

router.patch(
  '/:driverId/vehicle-display-photo',
  requireAdminAuth,
  requirePermission('verification.review'),
  async (req, res) => {
    try {
      const driverId = String(req.params.driverId || '').trim();
      const photoUrl = normalizeUploadPath(req.body?.photoUrl);
      if (!driverId) {
        return res.status(400).json({ error: 'Invalid driver id' });
      }
      if (!photoUrl) {
        return res.status(400).json({ error: 'photoUrl is required' });
      }

      const clerkClient = getUserStore();
      const user = await clerkClient.users.getUser(driverId);
      if (normalizeRole(user.publicMetadata?.role) !== 'driver') {
        return res.status(404).json({ error: 'Driver not found' });
      }

      const vehicleRow = await getDriverVehicle(driverId);
      if (!vehicleRow) {
        return res.status(404).json({ error: 'Vehicle documents not found for this driver' });
      }

      const candidates = collectVehiclePhotoCandidates(vehicleRow);
      if (!candidates.includes(photoUrl)) {
        return res.status(400).json({
          error: 'Selected photo is not one of this driver\'s uploaded vehicle photos',
        });
      }

      const remaining = candidates.filter((item) => item !== photoUrl);
      const nextFrontUrl = photoUrl;
      const nextRearUrl = remaining[0] || vehicleRow.car_photo_rear_url || null;
      const nextPhotoUrls = [nextFrontUrl, ...remaining];

      await query(
        `UPDATE driver_vehicle
         SET car_photo_front_url = ?,
             car_photo_rear_url = ?,
             car_photo_urls = ?
         WHERE driver_user_id = ?`,
        [
          nextFrontUrl,
          nextRearUrl,
          JSON.stringify(nextPhotoUrls),
          driverId,
        ]
      );

      await query(
        `UPDATE driver_availability
         SET car_photo_url = ?
         WHERE driver_user_id = ?`,
        [nextFrontUrl, driverId]
      );

      const refreshedVehicle = await getDriverVehicle(driverId);
      return res.json({
        ok: true,
        vehicleDocs: refreshedVehicle
          ? {
              carPhotoFrontUrl: normalizeUploadPath(refreshedVehicle.car_photo_front_url),
              carPhotoRearUrl: normalizeUploadPath(refreshedVehicle.car_photo_rear_url),
              carPhotoUrls: (() => {
                try {
                  return refreshedVehicle.car_photo_urls
                    ? JSON.parse(refreshedVehicle.car_photo_urls)
                        .map((value) => normalizeUploadPath(value))
                        .filter(Boolean)
                    : nextPhotoUrls;
                } catch {
                  return nextPhotoUrls;
                }
              })(),
            }
          : {
              carPhotoFrontUrl: nextFrontUrl,
              carPhotoRearUrl: nextRearUrl,
              carPhotoUrls: nextPhotoUrls,
            },
      });
    } catch (err) {
      console.error('PATCH /api/admin/drivers/:driverId/vehicle-display-photo', err);
      return res.status(500).json({ error: 'Server error' });
    }
  }
);

router.patch('/:driverId/review', requireAdminAuth, requirePermission('verification.review'), async (req, res) => {
  try {
    const driverId = String(req.params.driverId || '').trim();
    const target = String(req.body?.target || '').trim().toLowerCase();
    const action = String(req.body?.action || '').trim().toLowerCase();
    const rejectionReason = String(req.body?.rejectionReason || '').trim() || null;
    const allowResubmit = req.body?.allowResubmit !== false;
    const approvedTierKey = String(req.body?.approvedTierKey || '').trim().toLowerCase() || null;
    const approvedTierName = String(req.body?.approvedTierName || '').trim() || null;

    if (!driverId) {
      return res.status(400).json({ error: 'Invalid driver id' });
    }
    if (!['profile', 'vehicle', 'profile_image'].includes(target)) {
      return res.status(400).json({ error: 'target must be profile, vehicle, or profile_image' });
    }
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ error: 'action must be approve or reject' });
    }
    if (action === 'reject' && !rejectionReason) {
      return res.status(400).json({ error: 'rejectionReason is required when rejecting' });
    }

    const clerkClient = getUserStore();
    const user = await clerkClient.users.getUser(driverId);
    if (normalizeRole(user.publicMetadata?.role) !== 'driver') {
      return res.status(404).json({ error: 'Driver not found' });
    }

    const [identityRow, vehicleRow] = await Promise.all([
      getDriverIdentity(driverId),
      getDriverVehicle(driverId),
    ]);

    if (target === 'profile_image') {
      const privateMeta = user.privateMetadata || {};
      const pendingImageUrl = String(privateMeta.pendingDriverProfileImageUrl || '').trim();
      if (!pendingImageUrl) {
        return res.status(400).json({ error: 'Driver has not submitted a new profile picture' });
      }

      const nextPrivateMetadata = {
        ...privateMeta,
        driverProfileImageReviewStatus: action === 'approve' ? 'approved' : 'rejected',
        driverProfileImageReviewedAt: new Date().toISOString(),
        driverProfileImageRejectionReason: action === 'reject' ? rejectionReason : null,
      };

      if (action === 'approve') {
        nextPrivateMetadata.profileImageUrl = pendingImageUrl;
        nextPrivateMetadata.pendingDriverProfileImageUrl = null;
      }

      await mergePrivateMetadata(driverId, nextPrivateMetadata);

      return res.json({
        ok: true,
        target,
        action,
        profileImageReview: getDriverProfileImageReview(nextPrivateMetadata, 'driver'),
        driverProfile: null,
        vehicle: null,
      });
    }

    if (target === 'profile') {
      const usesPassport =
        isSouthAfricanDriver(identityRow) &&
        String(identityRow?.identity_document_type || '').trim().toLowerCase() === 'passport';
      if (
        !identityRow ||
        !identityRow.national_id_front_url ||
        (!usesPassport && !identityRow.national_id_back_url) ||
        !identityRow.driver_licence_url ||
        !identityRow.selfie_url ||
        !identityRow.selfie_with_id_card_url
      ) {
        return res.status(400).json({ error: 'Driver has not submitted profile documents' });
      }
      if (action === 'approve' && isSouthAfricanDriver(identityRow)) {
        const compliance = getSaProfileCompliance(identityRow);
        if (!compliance.complete || compliance.expired.length > 0) {
          return res.status(400).json({
            error: `SA profile compliance cannot be approved: ${[...compliance.missing, ...compliance.expired.map((item) => `${item} expired`)].join(', ')}`,
            saCompliance: compliance,
          });
        }
      }
      const status = action === 'approve' ? 'approved' : 'rejected';
      const canResubmit = action === 'approve' ? 1 : (allowResubmit ? 1 : 0);
      await query(
        `UPDATE driver_identity
         SET profile_status = ?, profile_reviewed_at = CURRENT_TIMESTAMP, profile_rejection_reason = ?,
             profile_can_resubmit = ?, updated_at = CURRENT_TIMESTAMP
         WHERE driver_user_id = ?`,
        [status, action === 'reject' ? rejectionReason : null, canResubmit, driverId]
      );
      const [updated] = await query('SELECT * FROM driver_identity WHERE driver_user_id = ? LIMIT 1', [driverId]);
      const driverProfile = updated
        ? {
            id: `profile_${driverId}`,
            status: updated.profile_status,
            submittedAt: updated.profile_submitted_at ? new Date(updated.profile_submitted_at).toISOString() : null,
            rejectionReason: updated.profile_rejection_reason || null,
            canResubmit: updated.profile_can_resubmit === undefined ? true : !!updated.profile_can_resubmit,
          }
        : null;
      return res.json({ ok: true, target, action, driverProfile, vehicle: null });
    }

    if (target === 'vehicle') {
      let vehiclePhotoCount = 0;
      try {
        const parsed = vehicleRow?.car_photo_urls ? JSON.parse(vehicleRow.car_photo_urls) : [];
        vehiclePhotoCount = Array.isArray(parsed) ? parsed.filter(Boolean).length : 0;
      } catch (_) {
        vehiclePhotoCount = 0;
      }
      const hasEnoughVehiclePhotos =
        vehiclePhotoCount >= 3 ||
        !!(vehicleRow?.car_photo_front_url && vehicleRow?.car_photo_rear_url);
      const isSouthAfrican = isSouthAfricanDriver(identityRow);
      const hasRequiredVehicleDetails = !!(
        vehicleRow?.number_plate &&
        vehicleRow?.make &&
        vehicleRow?.model &&
        vehicleRow?.year
      );
      const hasRequiredMarketDocuments = isSouthAfrican || !!(
        (vehicleRow?.vehicle_registration_book_url || vehicleRow?.vehicle_registration_url) &&
        vehicleRow?.insurance_url &&
        vehicleRow?.zinara_url
      );

      if (
        !vehicleRow ||
        !hasRequiredVehicleDetails ||
        !hasRequiredMarketDocuments ||
        !hasEnoughVehiclePhotos
      ) {
        return res.status(400).json({ error: 'Driver has not submitted vehicle documents' });
      }
      if (action === 'approve' && isSouthAfrican) {
        const compliance = getSaVehicleCompliance(vehicleRow);
        if (!compliance.complete || compliance.expired.length > 0) {
          return res.status(400).json({
            error: `SA vehicle compliance cannot be approved: ${[...compliance.missing, ...compliance.expired.map((item) => `${item} expired`)].join(', ')}`,
            saCompliance: compliance,
          });
        }
      }
      const status = action === 'approve' ? 'approved' : 'rejected';
      const canResubmit = action === 'approve' ? 1 : (allowResubmit ? 1 : 0);
      const tierKey = action === 'approve' ? (approvedTierKey || vehicleRow.vehicle_tier_key) : vehicleRow.vehicle_tier_key;
      const tierName = action === 'approve' ? (approvedTierName || vehicleRow.vehicle_tier_name) : vehicleRow.vehicle_tier_name;
      await query(
        `UPDATE driver_vehicle
         SET vehicle_status = ?, vehicle_reviewed_at = CURRENT_TIMESTAMP, vehicle_rejection_reason = ?,
             vehicle_can_resubmit = ?, vehicle_tier_key = ?, vehicle_tier_name = ?, updated_at = CURRENT_TIMESTAMP
         WHERE driver_user_id = ?`,
        [status, action === 'reject' ? rejectionReason : null, canResubmit, tierKey || null, tierName || null, driverId]
      );
      if (action === 'reject') {
        await query(
          `UPDATE driver_availability
           SET is_online = 0, updated_at = CURRENT_TIMESTAMP
           WHERE driver_user_id = ?`,
          [driverId]
        );
      }
      const [updated] = await query('SELECT * FROM driver_vehicle WHERE driver_user_id = ? LIMIT 1', [driverId]);
      const vehicle = updated
        ? {
            id: `vehicle_${driverId}`,
            status: updated.vehicle_status,
            submittedAt: updated.vehicle_submitted_at ? new Date(updated.vehicle_submitted_at).toISOString() : null,
            make: updated.make,
            model: updated.model,
            numberPlate: updated.number_plate,
            vehicleTierKey: updated.vehicle_tier_key,
            vehicleTierName: updated.vehicle_tier_name,
            rejectionReason: updated.vehicle_rejection_reason || null,
            canResubmit: updated.vehicle_can_resubmit === undefined ? true : !!updated.vehicle_can_resubmit,
          }
        : null;
      return res.json({ ok: true, target, action, driverProfile: null, vehicle });
    }
  } catch (err) {
    console.error('PATCH /api/admin/drivers/:driverId/review', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:driverId', requireAdminAuth, requirePermission('drivers.delete'), async (req, res) => {
  try {
    const driverId = String(req.params.driverId || '').trim();
    if (!driverId) {
      return res.status(400).json({ error: 'Invalid driver id' });
    }

    const clerkClient = getUserStore();
    const user = await clerkClient.users.getUser(driverId);
    if (normalizeRole(user.publicMetadata?.role) !== 'driver') {
      return res.status(404).json({ error: 'Driver not found' });
    }

    await deleteEndUserAccount(driverId, 'driver', {
      email: getPrimaryEmail(user),
      fullName: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || null,
      allowWalletBalance: true,
    });
    console.info('[admin.drivers] deleted', { driverId, adminId: req.admin?.id || null });
    return res.json({ ok: true });
  } catch (err) {
    const status = Number(err?.status) || 500;
    console.error('DELETE /api/admin/drivers/:driverId', err);
    return res.status(status).json({
      error: err?.message || 'Server error',
      code: err?.code || undefined,
      availableBalance: err?.availableBalance,
    });
  }
});

export default router;
