import { query, withTransaction } from '../db/connection.js';
import { getDriverWalletSettings } from './driver-wallet-settings.js';
import {
  getHireCommissionSettings,
  HIRE_COMMISSION_SOURCE_TYPE,
  previewHireCommission,
} from './hire-commission.js';
import { getPaymentProvider, normalizePaymentProvider } from './payment-providers/index.js';
import { createSmileCashPayoutPublicId, executeSmileCashExternalCashout, isCompanySmileCashNumber, normalizeZimMobile } from './smile-cash.js';
import { captureDriverCommissionReserveForCompletedRide } from './driver-cancellation-reserve.js';
import {
  getCommissionWaiver,
  recordCommissionWaiver,
  resolveDriverCommissionPolicy,
} from './market-commission.js';

/** @deprecated Use getDriverWalletSettings().commissionRatePercent */
export const DRIVER_WALLET_COMMISSION_RATE = 0.095;
/** @deprecated Use getDriverWalletSettings().currency */
export const DRIVER_WALLET_CURRENCY = 'USD';
const LOW_BALANCE_MESSAGE = 'Your Trust Express Wallet balance is too low. Please top up your wallet to continue receiving ride requests.';
const PAYMENTS_UNAVAILABLE_MESSAGE = 'Wallet top-ups are not available yet. Please check back soon.';
const CAPTAIN_PROMO_CURRENCY = 'USD';
const PENDING_TOPUP_ABANDON_MINUTES = Math.max(
  10,
  Math.min(Number(process.env.DRIVER_WALLET_PENDING_TOPUP_ABANDON_MINUTES || 30) || 30, 24 * 60)
);

function normalizeMoney(value) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100) / 100;
}

function buildWalletError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function getDriverMarketWalletSettings(driverUserId, baseSettings = null, { at = new Date(), connection = null } = {}) {
  const settings = baseSettings || await getDriverWalletSettings();
  const policy = await resolveDriverCommissionPolicy({
    driverUserId,
    baseCommissionRatePercent: settings.commissionRatePercent,
    at,
    connection,
  });
  const countryCode = policy.countryCode;
  const promotionActive = Boolean(policy.promotion);
  if (countryCode === 'ZA') {
    return {
      ...settings,
      countryCode,
      currency: 'ZAR',
      minimumBalanceUsd: promotionActive ? 0 : settings.minimumBalanceUsd,
      baseCommissionRatePercent: policy.baseCommissionRatePercent,
      commissionRatePercent: policy.commissionRatePercent,
      commissionPromotion: policy.promotion,
      paymentProvider: 'smilepay',
      supportsSmileCash: false,
      supportsEcoCash: false,
    };
  }
  return {
    ...settings,
    countryCode,
    baseCommissionRatePercent: policy.baseCommissionRatePercent,
    commissionRatePercent: policy.commissionRatePercent,
    commissionPromotion: policy.promotion,
    supportsSmileCash: true,
    supportsEcoCash: true,
  };
}

function makeReference(driverUserId) {
  const rawId = String(driverUserId || 'driver').replace(/[^a-zA-Z0-9]/g, '').slice(-12) || 'driver';
  return `dw_${rawId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function ensureDriverWallet(driverUserId, connection = null) {
  const conn = connection || null;
  const selectSql = `SELECT driver_user_id, available_balance, promotional_balance, owner_email, owner_full_name, account_deleted_at, created_at, updated_at
                     FROM driver_wallets
                     WHERE driver_user_id = ?
                     LIMIT 1`;

  const assertActive = (row) => {
    if (row?.account_deleted_at) {
      throw buildWalletError('This driver wallet belongs to a deleted account and can no longer be used', 409);
    }
    return row || null;
  };

  if (conn) {
    const [existing] = await conn.execute(selectSql, [driverUserId]);
    if (existing[0]) return assertActive(existing[0]);

    await conn.execute(
      `INSERT INTO driver_wallets (driver_user_id, available_balance)
       VALUES (?, 0.00)
       ON DUPLICATE KEY UPDATE driver_user_id = VALUES(driver_user_id)`,
      [driverUserId]
    );
    const [rows] = await conn.execute(selectSql, [driverUserId]);
    return assertActive(rows[0]);
  }

  const existingRows = await query(selectSql, [driverUserId]);
  if (existingRows[0]) return assertActive(existingRows[0]);

  await query(
    `INSERT INTO driver_wallets (driver_user_id, available_balance)
     VALUES (?, 0.00)
     ON DUPLICATE KEY UPDATE driver_user_id = VALUES(driver_user_id)`,
    [driverUserId]
  );
  const rows = await query(selectSql, [driverUserId]);
  return assertActive(rows[0]);
}

function mapWalletStatus(walletRow, settings) {
  const cashBalance = normalizeMoney(walletRow?.available_balance || 0);
  const promotionalBalance = normalizeMoney(walletRow?.promotional_balance || 0);
  const availableBalance = normalizeMoney(cashBalance + promotionalBalance);
  const minimumRequiredBalance = normalizeMoney(settings?.minimumBalanceUsd || 0);
  const paymentsEnabled = settings?.paymentsEnabled === true;
  // Balance gating only applies when the payments system is live.
  const walletEnabled = paymentsEnabled && settings?.walletEnabled !== false;
  const sufficientBalance = !walletEnabled || availableBalance >= minimumRequiredBalance;
  return {
    availableBalance,
    cashBalance,
    promotionalBalance,
    currency: settings?.currency || DRIVER_WALLET_CURRENCY,
    minimumRequiredBalance,
    topupMinAmount: normalizeMoney(settings?.topupMinAmount || 1),
    topupMaxAmount: normalizeMoney(settings?.topupMaxAmount || 500),
    commissionRatePercent: Number(settings?.commissionRatePercent ?? 9.5),
    baseCommissionRatePercent: Number(settings?.baseCommissionRatePercent ?? settings?.commissionRatePercent ?? 9.5),
    commissionPromotion: settings?.commissionPromotion || null,
    walletEnabled,
    paymentsEnabled,
    paymentProvider: normalizePaymentProvider(settings?.paymentProvider, 'paystack'),
    countryCode: settings?.countryCode || 'ZW',
    supportsSmileCash: settings?.supportsSmileCash !== false,
    supportsEcoCash: settings?.supportsEcoCash !== false,
    paymentsUnavailableMessage: paymentsEnabled ? '' : PAYMENTS_UNAVAILABLE_MESSAGE,
    sufficientBalance,
    lowBalanceMessage: sufficientBalance ? '' : LOW_BALANCE_MESSAGE,
    ownerEmail: walletRow?.owner_email || null,
    ownerFullName: walletRow?.owner_full_name || null,
    accountDeletedAt: walletRow?.account_deleted_at ? new Date(walletRow.account_deleted_at).toISOString() : null,
    createdAt: walletRow?.created_at ? new Date(walletRow.created_at).toISOString() : null,
    updatedAt: walletRow?.updated_at ? new Date(walletRow.updated_at).toISOString() : null,
  };
}

async function getDriverWithdrawableBalance(driverUserId, connection = null) {
  const executor = connection
    ? (sql, params) => connection.execute(sql, params).then(([rows]) => rows)
    : query;
  const [row] = await executor(
    `SELECT
       COALESCE(SUM(CASE
         WHEN transaction_type = 'manual_credit'
          AND source_type IN ('passenger_ride_payment', 'driver_wallet_cashout_refund')
         THEN amount
         WHEN transaction_type = 'manual_debit'
          AND source_type IN ('driver_wallet_cashout', 'passenger_ride_payment_reversal')
         THEN -amount
         ELSE 0
       END), 0) AS withdrawable_balance
     FROM driver_wallet_transactions
     WHERE driver_user_id = ?`,
    [driverUserId]
  );
  return normalizeMoney(row?.withdrawable_balance || 0);
}

export async function getDriverWalletStatus(driverUserId) {
  const [wallet, baseSettings] = await Promise.all([
    ensureDriverWallet(driverUserId),
    getDriverWalletSettings(),
  ]);
  const settings = await getDriverMarketWalletSettings(driverUserId, baseSettings);
  return mapWalletStatus(wallet, settings);
}

/**
 * Batch wallet summaries for admin lists. Does not create missing wallet rows.
 * Drivers without a wallet row are treated as 0 balance.
 */
export async function getDriverWalletSummariesByUserIds(driverUserIds = []) {
  const ids = [...new Set(
    (Array.isArray(driverUserIds) ? driverUserIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
  )];

  const settings = await getDriverWalletSettings();
  const summaryById = new Map();

  for (const id of ids) {
    summaryById.set(id, mapWalletStatus({ available_balance: 0 }, settings));
  }

  if (!ids.length) return summaryById;

  const placeholders = ids.map(() => '?').join(',');
  const rows = await query(
    `SELECT driver_user_id, available_balance, promotional_balance, created_at, updated_at
     FROM driver_wallets
     WHERE driver_user_id IN (${placeholders})`,
    ids
  );

  for (const row of rows || []) {
    summaryById.set(row.driver_user_id, mapWalletStatus(row, settings));
  }

  return summaryById;
}

export async function assertDriverWalletSufficient(driverUserId) {
  const status = await getDriverWalletStatus(driverUserId);
  // Legacy mode (payments off): drivers operate as before with no wallet checks.
  if (!status.paymentsEnabled) {
    return status;
  }
  if (!status.sufficientBalance) {
    const error = buildWalletError(status.lowBalanceMessage, 403);
    error.code = 'DRIVER_WALLET_LOW';
    error.walletStatus = status;
    throw error;
  }
  return status;
}

function mapTransactionRow(row, settings = null) {
  const currency = row.currency || settings?.currency || DRIVER_WALLET_CURRENCY;
  return {
    id: row.id,
    transactionType: row.transaction_type,
    amount: normalizeMoney(row.amount),
    currency,
    paymentMethod: row.payment_method || null,
    sourceType: row.source_type,
    sourceId: row.source_id || null,
    tripId: row.trip_id == null ? null : Number(row.trip_id),
    passengerUserId: row.passenger_user_id || null,
    passengerName: row.passenger_name || null,
    tripFareAmount: row.trip_fare_amount == null ? null : normalizeMoney(row.trip_fare_amount),
    commissionRatePercent: row.commission_rate_percent == null ? null : Number(row.commission_rate_percent),
    balanceBefore: normalizeMoney(row.balance_before),
    balanceAfter: normalizeMoney(row.balance_after),
    providerReference: row.provider_reference || null,
    externalTransactionId: row.external_transaction_id || null,
    description: row.description || null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

function mapTopupRow(row, settings = null) {
  const currency = row.currency || settings?.currency || DRIVER_WALLET_CURRENCY;
  return {
    id: row.id,
    reference: row.reference,
    provider: row.provider,
    requestedAmount: normalizeMoney(row.requested_amount),
    creditedAmount: row.credited_amount == null ? null : normalizeMoney(row.credited_amount),
    currency,
    status: row.status,
    authorizationUrl: row.authorization_url || null,
    accessCode: row.access_code || null,
    providerTransactionId: row.provider_transaction_id || null,
    paymentMethod: row.payment_method || null,
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

async function abandonStalePendingTopups(driverUserId = null) {
  const params = [PENDING_TOPUP_ABANDON_MINUTES];
  let driverFilter = '';
  if (driverUserId) {
    driverFilter = ' AND driver_user_id = ?';
    params.push(driverUserId);
  }
  const result = await query(
    `UPDATE driver_wallet_topups
     SET status = 'abandoned',
         verified_at = COALESCE(verified_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     WHERE status = 'pending'
       AND created_at < (CURRENT_TIMESTAMP - INTERVAL ? MINUTE)
       ${driverFilter}`,
    params
  );
  const affectedRows = Number(result?.affectedRows || 0);
  if (affectedRows > 0) {
    console.log('[driver.wallet.topup] stale pending abandoned', {
      driverUserId: driverUserId || null,
      affectedRows,
      abandonAfterMinutes: PENDING_TOPUP_ABANDON_MINUTES,
    });
  }
  return affectedRows;
}

export async function getDriverWalletDashboard(driverUserId, { limit = 50 } = {}) {
  await abandonStalePendingTopups(driverUserId);
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const [wallet, baseSettings] = await Promise.all([
    ensureDriverWallet(driverUserId),
    getDriverWalletSettings(),
  ]);
  const settings = await getDriverMarketWalletSettings(driverUserId, baseSettings);
  const [summaryRow] = await query(
    `SELECT
       COALESCE(SUM(CASE WHEN transaction_type = 'top_up_credit' THEN amount ELSE 0 END), 0) AS total_topups,
       COALESCE(SUM(CASE WHEN transaction_type IN ('commission_debit', 'promo_commission_debit') THEN ABS(amount) ELSE 0 END), 0) AS total_commission_paid
     FROM driver_wallet_transactions
     WHERE driver_user_id = ?`,
    [driverUserId]
  );
  const transactions = await query(
    `SELECT *
     FROM driver_wallet_transactions
     WHERE driver_user_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ${safeLimit}`,
    [driverUserId]
  );
  const pendingTopups = await query(
    `SELECT *
     FROM driver_wallet_topups
     WHERE driver_user_id = ?
       AND status = 'pending'
     ORDER BY created_at DESC
     LIMIT 10`,
    [driverUserId]
  );

  const withdrawableBalance = Math.min(
    normalizeMoney(wallet?.available_balance || 0),
    await getDriverWithdrawableBalance(driverUserId)
  );
  const [identity] = await query(
    `SELECT smile_cash_mobile, smile_cash_status
     FROM driver_identity
     WHERE driver_user_id = ?
     LIMIT 1`,
    [driverUserId]
  );
  return {
    wallet: {
      ...mapWalletStatus(wallet, settings),
      withdrawableBalance,
      smileCashMobile: identity?.smile_cash_mobile || null,
      smileCashStatus: identity?.smile_cash_status || null,
    },
    settings: {
      commissionRatePercent: Number(settings.commissionRatePercent ?? 9.5),
      baseCommissionRatePercent: Number(settings.baseCommissionRatePercent ?? settings.commissionRatePercent ?? 9.5),
      commissionPromotion: settings.commissionPromotion || null,
      topupMinAmount: normalizeMoney(settings.topupMinAmount || 1),
      topupMaxAmount: normalizeMoney(settings.topupMaxAmount || 500),
      walletEnabled: settings.walletEnabled !== false,
      paymentsEnabled: settings.paymentsEnabled === true,
      paymentProvider: normalizePaymentProvider(settings.paymentProvider, 'paystack'),
      currency: settings.currency || DRIVER_WALLET_CURRENCY,
      countryCode: settings.countryCode || 'ZW',
      supportsSmileCash: settings.supportsSmileCash !== false,
      supportsEcoCash: settings.supportsEcoCash !== false,
      paymentsUnavailableMessage: settings.paymentsEnabled === true ? '' : PAYMENTS_UNAVAILABLE_MESSAGE,
    },
    summary: {
      totalTopups: normalizeMoney(summaryRow?.total_topups || 0),
      totalCommissionPaid: normalizeMoney(summaryRow?.total_commission_paid || 0),
    },
    transactions: transactions.map((row) => mapTransactionRow(row, settings)),
    pendingTopups: pendingTopups.map((row) => mapTopupRow(row, settings)),
  };
}

export async function initializeDriverWalletTopup({
  driverUserId,
  driverEmail,
  amount,
  callbackUrl = null,
  firstName = '',
  lastName = '',
  mobilePhoneNumber = '',
  checkoutMode = null,
  cardDetails = null,
}) {
  const settings = await getDriverMarketWalletSettings(driverUserId);
  if (settings.paymentsEnabled !== true) {
    const error = buildWalletError(PAYMENTS_UNAVAILABLE_MESSAGE, 403);
    error.code = 'DRIVER_WALLET_PAYMENTS_DISABLED';
    throw error;
  }
  const currency = settings.currency || DRIVER_WALLET_CURRENCY;
  const providerId = normalizePaymentProvider(settings.paymentProvider, 'paystack');
  const provider = getPaymentProvider(providerId);
  const topupMinAmount = normalizeMoney(settings.topupMinAmount || 1);
  const topupMaxAmount = normalizeMoney(settings.topupMaxAmount || 500);
  const normalizedAmount = normalizeMoney(amount);
  if (!(normalizedAmount > 0)) {
    throw buildWalletError('Enter a valid top-up amount');
  }
  if (normalizedAmount < topupMinAmount) {
    throw buildWalletError(`Minimum top-up amount is ${currency} ${topupMinAmount.toFixed(2)}`);
  }
  if (normalizedAmount > topupMaxAmount) {
    throw buildWalletError(`Maximum top-up amount is ${currency} ${topupMaxAmount.toFixed(2)}`);
  }
  const email = String(driverEmail || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw buildWalletError('A valid driver email is required to start payment');
  }

  const reference = makeReference(driverUserId);
  const nextCallbackUrl = String(callbackUrl || '').trim() || undefined;

  const initializeResult = await provider.initializeTopup({
    reference,
    amount: normalizedAmount,
    currency,
    email,
    callbackUrl: nextCallbackUrl,
    driverUserId,
    firstName,
    lastName,
    mobilePhoneNumber,
    checkoutMode,
    cardDetails,
  });

  console.log('[driver.wallet.topup] provider initialized', {
    driverUserId,
    provider: providerId,
    reference,
    checkoutMode: initializeResult.checkoutMode || null,
    nextAction: initializeResult.nextAction || null,
    hasAuthorizationUrl: Boolean(initializeResult.authorizationUrl),
    externalTransactionId: initializeResult.externalTransactionId || null,
  });

  await ensureDriverWallet(driverUserId);
  await query(
    `INSERT INTO driver_wallet_topups (
       driver_user_id,
       provider,
       reference,
       requested_amount,
       credited_amount,
       currency,
       status,
       authorization_url,
       access_code,
       provider_transaction_id,
       raw_initialize_payload
     ) VALUES (?, ?, ?, ?, NULL, ?, 'pending', ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       provider = VALUES(provider),
       requested_amount = VALUES(requested_amount),
       authorization_url = VALUES(authorization_url),
       access_code = VALUES(access_code),
       provider_transaction_id = VALUES(provider_transaction_id),
       raw_initialize_payload = VALUES(raw_initialize_payload),
       updated_at = CURRENT_TIMESTAMP`,
    [
      driverUserId,
      providerId,
      reference,
      normalizedAmount,
      currency,
      initializeResult.authorizationUrl || null,
      initializeResult.accessCode || null,
      initializeResult.externalTransactionId || null,
      JSON.stringify(initializeResult.rawInitializePayload || {}),
    ]
  );

  return {
    reference,
    provider: providerId,
    checkoutMode: initializeResult.checkoutMode || null,
    nextAction: initializeResult.nextAction || null,
    authorizationUrl: initializeResult.authorizationUrl || null,
    accessCode: initializeResult.accessCode || null,
    externalTransactionId: initializeResult.externalTransactionId || null,
    amount: normalizedAmount,
    currency,
  };
}

async function applyVerifiedTopupCredit({
  driverUserId,
  reference,
  verification,
  settings,
}) {
  const currency = settings.currency || DRIVER_WALLET_CURRENCY;
  const safeReference = String(reference || '').trim();

  return withTransaction(async (connection) => {
    const [topupRows] = await connection.execute(
      `SELECT *
       FROM driver_wallet_topups
       WHERE reference = ?
         AND driver_user_id = ?
       LIMIT 1
       FOR UPDATE`,
      [safeReference, driverUserId]
    );
    const topup = topupRows[0] || null;
    if (!topup) {
      throw buildWalletError('Top-up not found', 404);
    }

    const wallet = await ensureDriverWallet(driverUserId, connection);
    const currentBalance = normalizeMoney(wallet?.available_balance || 0);

    if (topup.status === 'success') {
      return {
        topup: mapTopupRow(topup, settings),
        wallet: mapWalletStatus(wallet, settings),
        alreadyVerified: true,
      };
    }

    const expectedAmount = normalizeMoney(topup.requested_amount || 0);
    const nextStatus = verification.nextStatus || 'failed';
    let nextBalance = currentBalance;

    if (verification.wasSuccessful) {
      const creditedAmount = expectedAmount;
      nextBalance = normalizeMoney(currentBalance + creditedAmount);

      await connection.execute(
        `UPDATE driver_wallets
         SET available_balance = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE driver_user_id = ?`,
        [nextBalance, driverUserId]
      );

      await connection.execute(
        `INSERT INTO driver_wallet_transactions (
           driver_user_id,
           transaction_type,
           amount,
           currency,
           payment_method,
           source_type,
           source_id,
           balance_before,
           balance_after,
           provider_reference,
           external_transaction_id,
           description
         ) VALUES (?, 'top_up_credit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          driverUserId,
          creditedAmount,
          currency,
          verification.paymentMethod || null,
          verification.sourceType || `${String(topup.provider || 'wallet')}_topup`,
          safeReference,
          currentBalance,
          nextBalance,
          safeReference,
          verification.externalTransactionId || null,
          verification.description || 'Wallet top-up',
        ]
      );
    }

    await connection.execute(
      `UPDATE driver_wallet_topups
       SET status = ?,
           credited_amount = ?,
           provider_transaction_id = ?,
           payment_method = ?,
           paid_at = CASE WHEN ? = 'success' THEN CURRENT_TIMESTAMP ELSE paid_at END,
           verified_at = CURRENT_TIMESTAMP,
           raw_verify_payload = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE reference = ?
         AND driver_user_id = ?`,
      [
        nextStatus,
        verification.wasSuccessful ? expectedAmount : null,
        verification.externalTransactionId || null,
        verification.paymentMethod || null,
        nextStatus,
        JSON.stringify(verification.rawVerifyPayload || {}),
        safeReference,
        driverUserId,
      ]
    );

    const [updatedTopupRows] = await connection.execute(
      `SELECT *
       FROM driver_wallet_topups
       WHERE reference = ?
         AND driver_user_id = ?
       LIMIT 1`,
      [safeReference, driverUserId]
    );
    const [walletRows] = await connection.execute(
      `SELECT *
       FROM driver_wallets
       WHERE driver_user_id = ?
       LIMIT 1`,
      [driverUserId]
    );

    return {
      topup: mapTopupRow(updatedTopupRows[0] || topup, settings),
      wallet: mapWalletStatus(walletRows[0] || wallet, settings),
      alreadyVerified: false,
    };
  });
}

export async function verifyDriverWalletTopup(driverUserId, reference) {
  const settings = await getDriverMarketWalletSettings(driverUserId);
  const currency = settings.currency || DRIVER_WALLET_CURRENCY;
  const safeReference = String(reference || '').trim();
  if (!safeReference) {
    throw buildWalletError('reference is required');
  }

  const [existingTopup] = await query(
    `SELECT *
     FROM driver_wallet_topups
     WHERE reference = ?
       AND driver_user_id = ?
     LIMIT 1`,
    [safeReference, driverUserId]
  );
  if (!existingTopup) {
    throw buildWalletError('Top-up not found', 404);
  }

  const providerId = normalizePaymentProvider(existingTopup.provider || settings.paymentProvider, 'paystack');
  const provider = getPaymentProvider(providerId);
  console.log('[driver.wallet.topup] verify start', {
    driverUserId,
    reference: safeReference,
    provider: providerId,
    providerTransactionId: existingTopup.provider_transaction_id || null,
    currentStatus: existingTopup.status || null,
  });
  const verification = await provider.verifyTopup({
    reference: safeReference,
    alternateReference: existingTopup.provider_transaction_id || null,
    expectedAmount: existingTopup.requested_amount,
    expectedCurrency: existingTopup.currency || currency,
  });

  console.log('[driver.wallet.topup] verify provider result', {
    driverUserId,
    reference: safeReference,
    provider: providerId,
    wasSuccessful: Boolean(verification.wasSuccessful),
    nextStatus: verification.nextStatus || null,
    externalTransactionId: verification.externalTransactionId || null,
    paymentMethod: verification.paymentMethod || null,
  });

  return applyVerifiedTopupCredit({
    driverUserId,
    reference: safeReference,
    verification,
    settings,
  });
}

export async function reconcilePendingDriverWalletTopups({ limit = 25 } = {}) {
  await abandonStalePendingTopups();
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const pendingTopups = await query(
    `SELECT driver_user_id, reference, provider_transaction_id, created_at
     FROM driver_wallet_topups
     WHERE status = 'pending'
     ORDER BY created_at ASC
     LIMIT ${safeLimit}`
  );

  if (!Array.isArray(pendingTopups) || pendingTopups.length === 0) {
    return { checked: 0, success: 0, pending: 0, failed: 0, errors: 0 };
  }

  const summary = { checked: 0, success: 0, pending: 0, failed: 0, errors: 0 };
  for (const topup of pendingTopups) {
    const driverUserId = String(topup.driver_user_id || '').trim();
    const reference = String(topup.reference || '').trim();
    if (!driverUserId || !reference) continue;
    summary.checked += 1;
    try {
      const result = await verifyDriverWalletTopup(driverUserId, reference);
      const status = String(result?.topup?.status || '').toLowerCase();
      if (status === 'success') summary.success += 1;
      else if (status === 'failed' || status === 'cancelled' || status === 'abandoned') summary.failed += 1;
      else summary.pending += 1;
      console.log('[driver.wallet.topup.reconcile] checked', {
        driverUserId,
        reference,
        providerTransactionId: topup.provider_transaction_id || null,
        status: result?.topup?.status || null,
        walletBalance: result?.wallet?.availableBalance ?? null,
      });
    } catch (error) {
      summary.errors += 1;
      console.warn('[driver.wallet.topup.reconcile] verify failed', {
        driverUserId,
        reference,
        providerTransactionId: topup.provider_transaction_id || null,
        message: error?.message || String(error),
        status: error?.status || null,
        code: error?.code || null,
      });
    }
  }
  console.log('[driver.wallet.topup.reconcile] summary', summary);
  return summary;
}

export async function handleSmilePayWalletWebhook(body = {}) {
  console.log('[driver.wallet.topup] smilepay webhook received', {
    responseCode: body?.responseCode || body?.code || null,
    status: body?.status || body?.transactionStatus || body?.paymentStatus || null,
    orderReference: body?.orderReference || body?.order_reference || null,
    transactionReference: body?.transactionReference || body?.reference || null,
  });
  const settings = await getDriverWalletSettings();
  const provider = getPaymentProvider('smilepay');
  const parsed = provider.parseWebhook(body);
  const safeReference = String(parsed.reference || '').trim();
  if (!safeReference) {
    throw buildWalletError('orderReference is required', 400);
  }

  const [existingTopup] = await query(
    `SELECT *
     FROM driver_wallet_topups
     WHERE reference = ?
     LIMIT 1`,
    [safeReference]
  );
  if (!existingTopup) {
    throw buildWalletError('Top-up not found', 404);
  }

  const expectedAmount = normalizeMoney(existingTopup.requested_amount || 0);
  const expectedCurrency = String(existingTopup.currency || settings.currency || 'USD').toUpperCase();
  const amountMatched = normalizeMoney(parsed.verifiedAmount) === expectedAmount;
  const currencyMatched = String(parsed.verifiedCurrency || '').toUpperCase() === expectedCurrency;
  const verification = {
    ...parsed,
    wasSuccessful: parsed.wasSuccessful && amountMatched && currencyMatched,
    nextStatus: parsed.wasSuccessful && amountMatched && currencyMatched
      ? 'success'
      : parsed.nextStatus || 'failed',
  };

  return applyVerifiedTopupCredit({
    driverUserId: existingTopup.driver_user_id,
    reference: safeReference,
    verification,
    settings,
  });
}

/**
 * Credits a driver's wallet with a ledger row (manual_credit).
 * Idempotent when the same sourceType + sourceId already exists for the driver.
 */
export async function creditDriverWalletManual({
  driverUserId,
  amount,
  currency = null,
  description = 'Manual wallet credit',
  sourceType = 'manual_credit',
  sourceId = null,
  paymentMethod = null,
} = {}) {
  const settings = await getDriverWalletSettings();
  const creditedAmount = normalizeMoney(amount);
  if (!(creditedAmount > 0)) {
    throw buildWalletError('Credit amount must be greater than zero');
  }
  const creditCurrency = String(currency || settings.currency || DRIVER_WALLET_CURRENCY).toUpperCase();
  const safeSourceType = String(sourceType || 'manual_credit').trim() || 'manual_credit';
  const safeSourceId = sourceId == null ? null : String(sourceId).trim() || null;
  const safeDescription = String(description || 'Manual wallet credit').trim() || 'Manual wallet credit';

  return withTransaction(async (connection) => {
    if (safeSourceId) {
      const [existingRows] = await connection.execute(
        `SELECT id, balance_before, balance_after, amount, currency, created_at
         FROM driver_wallet_transactions
         WHERE driver_user_id = ?
           AND transaction_type = 'manual_credit'
           AND source_type = ?
           AND source_id = ?
         LIMIT 1`,
        [driverUserId, safeSourceType, safeSourceId]
      );
      if (existingRows[0]) {
        const wallet = await ensureDriverWallet(driverUserId, connection);
        return {
          credited: false,
          alreadyCredited: true,
          amount: normalizeMoney(existingRows[0].amount),
          currency: existingRows[0].currency || creditCurrency,
          wallet: mapWalletStatus(wallet, settings),
          transactionId: existingRows[0].id,
        };
      }
    }

    const wallet = await ensureDriverWallet(driverUserId, connection);
    const currentBalance = normalizeMoney(wallet?.available_balance || 0);
    const nextBalance = normalizeMoney(currentBalance + creditedAmount);

    await connection.execute(
      `UPDATE driver_wallets
       SET available_balance = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE driver_user_id = ?`,
      [nextBalance, driverUserId]
    );

    const [insertResult] = await connection.execute(
      `INSERT INTO driver_wallet_transactions (
         driver_user_id,
         transaction_type,
         amount,
         currency,
         payment_method,
         source_type,
         source_id,
         balance_before,
         balance_after,
         provider_reference,
         external_transaction_id,
         description
       ) VALUES (?, 'manual_credit', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      [
        driverUserId,
        creditedAmount,
        creditCurrency,
        paymentMethod,
        safeSourceType,
        safeSourceId,
        currentBalance,
        nextBalance,
        safeDescription,
      ]
    );

    const [walletRows] = await connection.execute(
      `SELECT driver_user_id, available_balance, created_at, updated_at
       FROM driver_wallets
       WHERE driver_user_id = ?
       LIMIT 1`,
      [driverUserId]
    );

    return {
      credited: true,
      alreadyCredited: false,
      amount: creditedAmount,
      currency: creditCurrency,
      wallet: mapWalletStatus(walletRows[0] || { ...wallet, available_balance: nextBalance }, settings),
      transactionId: insertResult?.insertId || null,
    };
  });
}

export async function cashOutDriverWallet({
  driverUserId,
  amount = null,
  narration = 'Trust Express wallet cash out',
} = {}) {
  const settings = await getDriverMarketWalletSettings(driverUserId);
  if (settings.supportsSmileCash === false) {
    throw buildWalletError('SmileCash cash-outs are not available for South African accounts.', 403);
  }
  const requestedAmount = amount == null ? null : normalizeMoney(amount);
  if (requestedAmount !== null && !(requestedAmount > 0)) {
    throw buildWalletError('Cash-out amount must be greater than zero');
  }

  const [identity] = await query(
    `SELECT smile_cash_mobile, smile_cash_status
     FROM driver_identity
     WHERE driver_user_id = ?
     LIMIT 1`,
    [driverUserId]
  );
  const receiverMobile = normalizeZimMobile(identity?.smile_cash_mobile || '');
  if (!receiverMobile || String(identity?.smile_cash_status || '').toLowerCase() !== 'active') {
    throw buildWalletError('Open an active Smile Cash wallet before cashing out', 409);
  }
  if (isCompanySmileCashNumber(receiverMobile)) {
    throw buildWalletError(
      'The company Smile Cash number is linked on this account. Unlink it and link your personal Smile Cash number, then cash out again.',
      409
    );
  }

  const currency = String(settings.currency || DRIVER_WALLET_CURRENCY || 'USD').toUpperCase();
  const publicId = createSmileCashPayoutPublicId();

  const cashout = await withTransaction(async (connection) => {
    await connection.execute(
      `INSERT INTO driver_wallets (driver_user_id, available_balance)
       VALUES (?, 0.00)
       ON DUPLICATE KEY UPDATE driver_user_id = VALUES(driver_user_id)`,
      [driverUserId]
    );

    const [walletRows] = await connection.execute(
      `SELECT available_balance
       FROM driver_wallets
       WHERE driver_user_id = ?
       LIMIT 1
       FOR UPDATE`,
      [driverUserId]
    );
    const balanceBefore = normalizeMoney(walletRows[0]?.available_balance || 0);
    const withdrawableBalance = Math.min(balanceBefore, await getDriverWithdrawableBalance(driverUserId, connection));
    const debitAmount = requestedAmount == null ? withdrawableBalance : requestedAmount;
    if (!(debitAmount > 0)) {
      throw buildWalletError('No passenger-payment earnings are available to cash out', 409);
    }
    if (debitAmount > withdrawableBalance) {
      throw buildWalletError('Cash-out amount exceeds withdrawable passenger-payment earnings', 409);
    }

    const balanceAfter = normalizeMoney(balanceBefore - debitAmount);
    await connection.execute(
      `UPDATE driver_wallets
       SET available_balance = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE driver_user_id = ?`,
      [balanceAfter, driverUserId]
    );

    const [transactionResult] = await connection.execute(
      `INSERT INTO driver_wallet_transactions (
         driver_user_id,
         transaction_type,
         amount,
         currency,
         payment_method,
         source_type,
         source_id,
         balance_before,
         balance_after,
         provider_reference,
         description
       ) VALUES (?, 'manual_debit', ?, ?, 'smile_cash', 'driver_wallet_cashout', ?, ?, ?, ?, ?)`,
      [
        driverUserId,
        debitAmount,
        currency,
        publicId,
        balanceBefore,
        balanceAfter,
        publicId,
        'Driver wallet cash out to Smile Cash',
      ]
    );

    const [cashoutResult] = await connection.execute(
      `INSERT INTO driver_wallet_cashouts (
         public_id,
         driver_user_id,
         amount,
         currency,
         receiver_mobile,
         status,
         wallet_debit_transaction_id
       ) VALUES (?, ?, ?, ?, ?, 'processing', ?)`,
      [publicId, driverUserId, debitAmount, currency, receiverMobile, transactionResult?.insertId || null]
    );

    return {
      id: cashoutResult?.insertId,
      publicId,
      amount: debitAmount,
      currency,
      receiverMobile,
      balanceAfter,
    };
  });

  try {
    const result = await executeSmileCashExternalCashout({
      receiverMobile,
      amount: cashout.amount,
      currency,
      narration,
    });

    await query(
      `UPDATE driver_wallet_cashouts
       SET status = 'success',
           auth_transaction_id = ?,
           payment_transaction_id = ?,
           provider_payload = ?,
           completed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        result.authTransactionId,
        result.paymentTransactionId,
        JSON.stringify({ auth: result.authPayload, payment: result.paymentPayload }),
        cashout.id,
      ]
    );
    return { ...cashout, status: 'success' };
  } catch (err) {
    const refund = await creditDriverWalletManual({
      driverUserId,
      amount: cashout.amount,
      currency,
      description: `Refund failed cash out ${cashout.publicId}`,
      sourceType: 'driver_wallet_cashout_refund',
      sourceId: cashout.publicId,
      paymentMethod: 'smile_cash_refund',
    });
    await query(
      `UPDATE driver_wallet_cashouts
       SET status = 'failed',
           refund_transaction_id = ?,
           error_message = ?,
           provider_payload = ?
       WHERE id = ?`,
      [
        refund.transactionId || null,
        String(err.message || 'Cash out failed').slice(0, 1000),
        JSON.stringify(err.providerPayload || {}),
        cashout.id,
      ]
    );
    throw err;
  }
}

/**
 * Credits non-withdrawable promotional float from Captain rewards.
 * Idempotent per driver + cycle via source_type/source_id.
 */
export async function creditCaptainPromotionalFloat({
  driverUserId,
  amount,
  cycleId,
  description = 'Captain reward promotional credit',
} = {}) {
  const settings = await getDriverWalletSettings();
  const creditedAmount = normalizeMoney(amount);
  if (!(creditedAmount > 0)) {
    throw buildWalletError('Captain reward amount must be greater than zero');
  }
  const currency = CAPTAIN_PROMO_CURRENCY;
  const safeSourceId = String(cycleId || '').trim();
  if (!safeSourceId) {
    throw buildWalletError('Captain reward cycle id is required');
  }

  return withTransaction(async (connection) => {
    const [existingRows] = await connection.execute(
      `SELECT id, amount
       FROM driver_wallet_transactions
       WHERE driver_user_id = ?
         AND transaction_type = 'captain_promo_credit'
         AND source_type = 'captain_reward'
         AND source_id = ?
       LIMIT 1`,
      [driverUserId, safeSourceId]
    );
    if (existingRows[0]) {
      const wallet = await ensureDriverWallet(driverUserId, connection);
      return {
        credited: false,
        alreadyCredited: true,
        amount: normalizeMoney(existingRows[0].amount),
        currency,
        wallet: mapWalletStatus(wallet, settings),
        transactionId: existingRows[0].id,
      };
    }

    const wallet = await ensureDriverWallet(driverUserId, connection);
    const promoBefore = normalizeMoney(wallet?.promotional_balance || 0);
    const promoAfter = normalizeMoney(promoBefore + creditedAmount);

    await connection.execute(
      `UPDATE driver_wallets
       SET promotional_balance = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE driver_user_id = ?`,
      [promoAfter, driverUserId]
    );

    const [insertResult] = await connection.execute(
      `INSERT INTO driver_wallet_transactions (
         driver_user_id,
         transaction_type,
         amount,
         currency,
         payment_method,
         source_type,
         source_id,
         balance_before,
         balance_after,
         description
       ) VALUES (?, 'captain_promo_credit', ?, ?, NULL, 'captain_reward', ?, ?, ?, ?)`,
      [
        driverUserId,
        creditedAmount,
        currency,
        safeSourceId,
        promoBefore,
        promoAfter,
        String(description || 'Captain reward promotional credit').trim(),
      ]
    );

    const [walletRows] = await connection.execute(
      `SELECT driver_user_id, available_balance, promotional_balance, created_at, updated_at
       FROM driver_wallets
       WHERE driver_user_id = ?
       LIMIT 1`,
      [driverUserId]
    );

    return {
      credited: true,
      alreadyCredited: false,
      amount: creditedAmount,
      currency,
      wallet: mapWalletStatus(walletRows[0] || { ...wallet, promotional_balance: promoAfter }, settings),
      transactionId: insertResult?.insertId || null,
    };
  });
}

/**
 * uk_driver_wallet_commission_source allows one row per (driver, source_type, source_id), so when a fee
 * is split between promotional and cash balance the promo row needs its own source_id.
 */
function promoCommissionSourceId(sourceId) {
  return `${sourceId}:promo`;
}

export async function deductCommissionForCompletedRide({
  driverUserId,
  rideRequestId,
  tripFareAmount,
  passengerUserId = null,
  passengerName = null,
}) {
  const [ridePayment] = await query(
    `SELECT payment_status, payment_method, completed_at, requested_at
     FROM ride_requests
     WHERE id = ?
     LIMIT 1`,
    [rideRequestId]
  );
  const commissionAt = ridePayment?.completed_at || ridePayment?.requested_at || new Date();
  const settings = await getDriverMarketWalletSettings(driverUserId, null, { at: commissionAt });
  const currency = settings.currency || DRIVER_WALLET_CURRENCY;
  const commissionRatePercent = Number(settings.commissionRatePercent ?? 9.5);
  const commissionRate = commissionRatePercent / 100;
  const fareAmount = normalizeMoney(tripFareAmount);

  const existingWaiver = await getCommissionWaiver({
    driverUserId,
    sourceType: 'trip_commission',
    sourceId: rideRequestId,
  });
  if (existingWaiver || commissionRatePercent <= 0) {
    if (!existingWaiver) {
      await recordCommissionWaiver({
        driverUserId,
        sourceType: 'trip_commission',
        sourceId: rideRequestId,
        policy: {
          countryCode: settings.countryCode,
          baseCommissionRatePercent: settings.baseCommissionRatePercent,
          commissionRatePercent,
          promotion: settings.commissionPromotion,
        },
        fareAmount,
        currency,
      });
    }
    return {
      charged: false,
      skipped: true,
      reason: 'market_commission_promotion',
      commissionAmount: 0,
      commissionRatePercent: 0,
      commissionPromotion: settings.commissionPromotion || null,
    };
  }

  const capturedReserve = await captureDriverCommissionReserveForCompletedRide(rideRequestId);
  if (capturedReserve?.status === 'captured') {
    return {
      charged: capturedReserve.alreadyCaptured !== true,
      alreadyCharged: capturedReserve.alreadyCaptured === true,
      reservedAtAssignment: true,
      commissionAmount: capturedReserve.reservedAmount,
      commissionRatePercent: capturedReserve.commissionRatePercent,
    };
  }

  const paymentStatus = String(ridePayment?.payment_status || '').toLowerCase();
  const paymentMethod = String(ridePayment?.payment_method || '').toLowerCase();
  if (paymentStatus === 'paid' && paymentMethod && paymentMethod !== 'cash') {
    return {
      charged: false,
      skipped: true,
      reason: 'already_netted_on_online_payment',
      commissionAmount: 0,
      commissionRatePercent,
    };
  }

  // Payments system off: skip commission — behave like the pre-wallet default.
  if (settings.paymentsEnabled !== true) {
    return {
      charged: false,
      skipped: true,
      reason: 'payments_disabled',
      commissionAmount: 0,
      commissionRatePercent,
    };
  }

  if (!(fareAmount > 0)) {
    return {
      charged: false,
      commissionAmount: 0,
      commissionRatePercent,
    };
  }

  return withTransaction(async (connection) => {
    const wallet = await ensureDriverWallet(driverUserId, connection);
    const [existingRows] = await connection.execute(
      `SELECT id, transaction_type, amount, balance_after
       FROM driver_wallet_transactions
       WHERE driver_user_id = ?
         AND source_type = 'trip_commission'
         AND source_id IN (?, ?)
       ORDER BY id ASC`,
      [driverUserId, String(rideRequestId), promoCommissionSourceId(rideRequestId)]
    );
    if (existingRows.length > 0) {
      const commissionAmount = existingRows.reduce(
        (sum, row) => sum + Math.abs(normalizeMoney(row.amount)),
        0
      );
      const cashRow = existingRows.find((row) => row.transaction_type === 'commission_debit') || existingRows[existingRows.length - 1];
      return {
        charged: false,
        alreadyCharged: true,
        commissionAmount: normalizeMoney(commissionAmount),
        commissionRatePercent,
        balanceAfter: normalizeMoney(cashRow.balance_after),
      };
    }

    const balanceBefore = normalizeMoney(wallet?.available_balance || 0);
    const promoBefore = normalizeMoney(wallet?.promotional_balance || 0);
    const commissionAmount = normalizeMoney(fareAmount * commissionRate);
    const promoUsed = normalizeMoney(Math.min(promoBefore, commissionAmount));
    const cashUsed = normalizeMoney(commissionAmount - promoUsed);
    const promoAfter = normalizeMoney(promoBefore - promoUsed);
    const balanceAfter = normalizeMoney(balanceBefore - cashUsed);

    await connection.execute(
      `UPDATE driver_wallets
       SET available_balance = ?,
           promotional_balance = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE driver_user_id = ?`,
      [balanceAfter, promoAfter, driverUserId]
    );

    if (promoUsed > 0) {
      await connection.execute(
        `INSERT INTO driver_wallet_transactions (
           driver_user_id,
           transaction_type,
           amount,
           currency,
           payment_method,
           source_type,
           source_id,
           trip_id,
           passenger_user_id,
           passenger_name,
           trip_fare_amount,
           commission_rate_percent,
           balance_before,
           balance_after,
           description
         ) VALUES (?, 'promo_commission_debit', ?, ?, NULL, 'trip_commission', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          driverUserId,
          normalizeMoney(-promoUsed),
          currency,
          promoCommissionSourceId(rideRequestId),
          Number(rideRequestId),
          passengerUserId,
          passengerName,
          fareAmount,
          commissionRatePercent,
          promoBefore,
          promoAfter,
          `Promotional float applied to service fee for trip #${rideRequestId}`,
        ]
      );
    }

    if (cashUsed > 0) {
      await connection.execute(
        `INSERT INTO driver_wallet_transactions (
           driver_user_id,
           transaction_type,
           amount,
           currency,
           payment_method,
           source_type,
           source_id,
           trip_id,
           passenger_user_id,
           passenger_name,
           trip_fare_amount,
           commission_rate_percent,
           balance_before,
           balance_after,
           description
         ) VALUES (?, 'commission_debit', ?, ?, NULL, 'trip_commission', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          driverUserId,
          normalizeMoney(-cashUsed),
          currency,
          String(rideRequestId),
          Number(rideRequestId),
          passengerUserId,
          passengerName,
          fareAmount,
          commissionRatePercent,
          balanceBefore,
          balanceAfter,
          `Trust Express service fee for trip #${rideRequestId}`,
        ]
      );
    }

    return {
      charged: true,
      alreadyCharged: false,
      commissionAmount,
      promoUsed,
      cashUsed,
      commissionRatePercent,
      balanceBefore,
      balanceAfter,
      promotionalBalanceAfter: promoAfter,
    };
  });
}

export async function deductCommissionForCompletedHire({
  driverUserId,
  hireBookingId,
  hireRequestId = null,
  transportAmount,
  expensesAmount = 0,
  category = null,
  tripType = null,
  distanceKm = null,
  passengerUserId = null,
  passengerName = null,
}) {
  const walletSettings = await getDriverWalletSettings();
  const hireSettings = await getHireCommissionSettings();
  const preview = previewHireCommission({
    settings: hireSettings,
    category,
    tripType,
    distanceKm,
    transportAmount,
    expensesAmount,
  });
  const currency = walletSettings.currency || DRIVER_WALLET_CURRENCY;
  const commissionRatePercent = preview.commissionRatePercent;
  const fareAmount = preview.commissionBase;
  const policy = await resolveDriverCommissionPolicy({
    driverUserId,
    baseCommissionRatePercent: commissionRatePercent,
  });
  const existingWaiver = await getCommissionWaiver({
    driverUserId,
    sourceType: HIRE_COMMISSION_SOURCE_TYPE,
    sourceId: hireBookingId,
  });
  if (existingWaiver || policy.commissionRatePercent <= 0) {
    if (!existingWaiver) {
      await recordCommissionWaiver({
        driverUserId,
        sourceType: HIRE_COMMISSION_SOURCE_TYPE,
        sourceId: hireBookingId,
        policy,
        fareAmount,
        currency: policy.countryCode === 'ZA' ? 'ZAR' : currency,
      });
    }
    return {
      charged: false,
      skipped: true,
      reason: 'market_commission_promotion',
      commissionAmount: 0,
      commissionRatePercent: 0,
      preview: {
        ...preview,
        commissionRatePercent: 0,
        commissionAmount: 0,
        operatorReceives: normalizeMoney(transportAmount),
      },
      commissionPromotion: policy.promotion || null,
    };
  }

  if (walletSettings.paymentsEnabled !== true) {
    return {
      charged: false,
      skipped: true,
      reason: 'payments_disabled',
      commissionAmount: 0,
      commissionRatePercent,
      preview,
    };
  }

  if (hireSettings.enabled !== true) {
    return {
      charged: false,
      skipped: true,
      reason: 'hire_commission_disabled',
      commissionAmount: 0,
      commissionRatePercent,
      preview,
    };
  }

  if (!(fareAmount > 0) || !(preview.commissionAmount > 0)) {
    return {
      charged: false,
      commissionAmount: 0,
      commissionRatePercent,
      preview,
    };
  }

  return withTransaction(async (connection) => {
    const wallet = await ensureDriverWallet(driverUserId, connection);
    const [existingRows] = await connection.execute(
      `SELECT id, transaction_type, amount, balance_after
       FROM driver_wallet_transactions
       WHERE driver_user_id = ?
         AND source_type = ?
         AND source_id IN (?, ?)
       ORDER BY id ASC`,
      [driverUserId, HIRE_COMMISSION_SOURCE_TYPE, String(hireBookingId), promoCommissionSourceId(hireBookingId)]
    );
    if (existingRows.length > 0) {
      const commissionAmount = existingRows.reduce(
        (sum, row) => sum + Math.abs(normalizeMoney(row.amount)),
        0
      );
      const cashRow = existingRows.find((row) => row.transaction_type === 'commission_debit') || existingRows[existingRows.length - 1];
      return {
        charged: false,
        alreadyCharged: true,
        commissionAmount: normalizeMoney(commissionAmount),
        commissionRatePercent,
        balanceAfter: normalizeMoney(cashRow.balance_after),
        preview,
      };
    }

    const balanceBefore = normalizeMoney(wallet?.available_balance || 0);
    const promoBefore = normalizeMoney(wallet?.promotional_balance || 0);
    const commissionAmount = preview.commissionAmount;
    const promoUsed = normalizeMoney(Math.min(promoBefore, commissionAmount));
    const cashUsed = normalizeMoney(commissionAmount - promoUsed);
    const promoAfter = normalizeMoney(promoBefore - promoUsed);
    const balanceAfter = normalizeMoney(balanceBefore - cashUsed);
    const bandLabel = preview.band?.label || 'hire';
    const bookingLabel = hireRequestId ? `#${hireRequestId}` : `#${hireBookingId}`;

    await connection.execute(
      `UPDATE driver_wallets
       SET available_balance = ?,
           promotional_balance = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE driver_user_id = ?`,
      [balanceAfter, promoAfter, driverUserId]
    );

    if (promoUsed > 0) {
      await connection.execute(
        `INSERT INTO driver_wallet_transactions (
           driver_user_id,
           transaction_type,
           amount,
           currency,
           payment_method,
           source_type,
           source_id,
           trip_id,
           passenger_user_id,
           passenger_name,
           trip_fare_amount,
           commission_rate_percent,
           balance_before,
           balance_after,
           description
         ) VALUES (?, 'promo_commission_debit', ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        [
          driverUserId,
          normalizeMoney(-promoUsed),
          currency,
          HIRE_COMMISSION_SOURCE_TYPE,
          promoCommissionSourceId(hireBookingId),
          passengerUserId,
          passengerName,
          fareAmount,
          commissionRatePercent,
          promoBefore,
          promoAfter,
          `Promotional float applied to hire service fee (${bandLabel}) for booking ${bookingLabel}`,
        ]
      );
    }

    if (cashUsed > 0) {
      await connection.execute(
        `INSERT INTO driver_wallet_transactions (
           driver_user_id,
           transaction_type,
           amount,
           currency,
           payment_method,
           source_type,
           source_id,
           trip_id,
           passenger_user_id,
           passenger_name,
           trip_fare_amount,
           commission_rate_percent,
           balance_before,
           balance_after,
           description
         ) VALUES (?, 'commission_debit', ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        [
          driverUserId,
          normalizeMoney(-cashUsed),
          currency,
          HIRE_COMMISSION_SOURCE_TYPE,
          String(hireBookingId),
          passengerUserId,
          passengerName,
          fareAmount,
          commissionRatePercent,
          balanceBefore,
          balanceAfter,
          `Trust Express hire service fee (${bandLabel}) for booking ${bookingLabel}`,
        ]
      );
    }

    return {
      charged: true,
      alreadyCharged: false,
      commissionAmount,
      promoUsed,
      cashUsed,
      commissionRatePercent,
      balanceBefore,
      balanceAfter,
      promotionalBalanceAfter: promoAfter,
      preview,
    };
  });
}

/**
 * Admin ledger lookup for live or deleted drivers (by email or clerk user id).
 * Wallet rows and transactions are preserved after account deletion.
 */
export async function getAdminDriverWalletLedger({
  email = null,
  driverUserId = null,
  limit = 100,
} = {}) {
  const settings = await getDriverWalletSettings();
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 250);
  const normalizedEmail = String(email || '').trim().toLowerCase();
  let resolvedDriverUserId = String(driverUserId || '').trim() || null;

  if (!resolvedDriverUserId && normalizedEmail) {
    const [byOwnerEmail] = await query(
      `SELECT driver_user_id
       FROM driver_wallets
       WHERE LOWER(owner_email) = ?
       ORDER BY account_deleted_at IS NULL DESC, updated_at DESC
       LIMIT 1`,
      [normalizedEmail]
    );
    if (byOwnerEmail?.driver_user_id) {
      resolvedDriverUserId = byOwnerEmail.driver_user_id;
    } else {
      // Fall back to Clerk for live accounts that have not been snapshotted yet.
      try {
        const { getUserStore } = await import('./user-store.js');
        const { toAppUser } = await import('./users.js');
        const clerk = getUserStore();
        const list = await clerk.users.getUserList({ emailAddress: [normalizedEmail], limit: 10 });
        const users = Array.isArray(list?.data) ? list.data : [];
        const driver = users
          .map((user) => toAppUser(user))
          .find((appUser) => appUser.role === 'driver');
        if (driver?.clerk_user_id) {
          resolvedDriverUserId = driver.clerk_user_id;
        }
      } catch {
        // Ignore Clerk lookup failures; ledger may still exist under email snapshot.
      }
    }
  }

  if (!resolvedDriverUserId) {
    throw buildWalletError('No driver wallet found for that email or user id', 404);
  }

  const walletRows = await query(
    `SELECT driver_user_id, available_balance, promotional_balance, owner_email, owner_full_name, account_deleted_at, created_at, updated_at
     FROM driver_wallets
     WHERE driver_user_id = ?
     LIMIT 1`,
    [resolvedDriverUserId]
  );
  const walletRow = walletRows[0] || {
    driver_user_id: resolvedDriverUserId,
    available_balance: 0,
    promotional_balance: 0,
    owner_email: normalizedEmail || null,
    owner_full_name: null,
    account_deleted_at: null,
    created_at: null,
    updated_at: null,
  };

  const [summaryRow] = await query(
    `SELECT
       COALESCE(SUM(CASE WHEN transaction_type IN ('top_up_credit', 'manual_credit', 'captain_promo_credit', 'cancellation_reserve_refund', 'promo_cancellation_reserve_refund') THEN amount ELSE 0 END), 0) AS total_credits,
       COALESCE(SUM(CASE WHEN transaction_type IN ('commission_debit', 'manual_debit', 'promo_commission_debit', 'cancellation_reserve_hold', 'promo_cancellation_reserve_hold') THEN ABS(amount) ELSE 0 END), 0) AS total_debits,
       COALESCE(SUM(CASE WHEN transaction_type IN ('promo_commission_debit', 'promo_cancellation_reserve_hold') THEN ABS(amount) ELSE 0 END), 0) AS total_promotional_debits,
       COUNT(*) AS transaction_count
     FROM driver_wallet_transactions
     WHERE driver_user_id = ?`,
    [resolvedDriverUserId]
  );

  const transactions = await query(
    `SELECT *
     FROM driver_wallet_transactions
     WHERE driver_user_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ${safeLimit}`,
    [resolvedDriverUserId]
  );

  return {
    driverUserId: resolvedDriverUserId,
    wallet: mapWalletStatus(walletRow, settings),
    summary: {
      totalCredits: normalizeMoney(summaryRow?.total_credits || 0),
      totalDebits: normalizeMoney(summaryRow?.total_debits || 0),
      totalPromotionalDebits: normalizeMoney(summaryRow?.total_promotional_debits || 0),
      transactionCount: Number(summaryRow?.transaction_count || 0),
    },
    transactions: (transactions || []).map((row) => mapTransactionRow(row, settings)),
  };
}
