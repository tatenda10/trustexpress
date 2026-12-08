import { query } from '../db/connection.js';

let warnedMissingSchema = false;

function normalizeMoney(value) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100) / 100;
}

function normalizeRate(value, fallback = 0) {
  const rate = Number(value);
  return Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 100) : fallback;
}

function executor(connection) {
  return connection
    ? (sql, params) => connection.execute(sql, params).then(([rows]) => rows)
    : query;
}

function isMissingPromotionSchema(error) {
  return error?.code === 'ER_NO_SUCH_TABLE' || error?.errno === 1146;
}

function warnMissingSchema(error) {
  if (warnedMissingSchema) return;
  warnedMissingSchema = true;
  console.warn('[market.commission] promotion schema is unavailable; using standard commission', {
    message: error?.message || String(error),
  });
}

export async function resolveDriverCommissionPolicy({
  driverUserId,
  baseCommissionRatePercent,
  at = new Date(),
  connection = null,
}) {
  const baseRate = normalizeRate(baseCommissionRatePercent, 0);
  const execute = executor(connection);
  try {
    const [row] = await execute(
      `SELECT
         COALESCE(di.registration_country_code, u.registration_country_code, 'ZW') AS country_code,
         p.id AS promotion_id,
         p.label AS promotion_label,
         p.enabled AS promotion_enabled,
         p.commission_rate_percent AS promotion_rate_percent,
         p.starts_at,
         p.ends_at
       FROM users u
       LEFT JOIN driver_identity di ON di.driver_user_id = u.clerk_user_id
       LEFT JOIN market_commission_promotions p
         ON p.country_code = COALESCE(di.registration_country_code, u.registration_country_code, 'ZW')
       WHERE u.clerk_user_id = ?
       LIMIT 1`,
      [driverUserId]
    );
    const countryCode = String(row?.country_code || 'ZW').trim().toUpperCase() === 'ZA' ? 'ZA' : 'ZW';
    const effectiveAt = at instanceof Date ? at : new Date(at);
    const effectiveTime = Number.isNaN(effectiveAt.getTime()) ? Date.now() : effectiveAt.getTime();
    const startsAt = row?.starts_at ? new Date(row.starts_at) : null;
    const endsAt = row?.ends_at ? new Date(row.ends_at) : null;
    const promotionActive = row?.promotion_enabled === 1
      && startsAt && !Number.isNaN(startsAt.getTime())
      && endsAt && !Number.isNaN(endsAt.getTime())
      && effectiveTime >= startsAt.getTime()
      && effectiveTime < endsAt.getTime();
    return {
      countryCode,
      baseCommissionRatePercent: baseRate,
      commissionRatePercent: promotionActive
        ? normalizeRate(row?.promotion_rate_percent, baseRate)
        : baseRate,
      promotion: promotionActive
        ? {
            id: Number(row.promotion_id),
            label: row.promotion_label,
            startsAt: startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
          }
        : null,
    };
  } catch (error) {
    if (!isMissingPromotionSchema(error)) throw error;
    warnMissingSchema(error);
    const [marketRow] = await execute(
      `SELECT COALESCE(di.registration_country_code, u.registration_country_code, 'ZW') AS country_code
       FROM users u
       LEFT JOIN driver_identity di ON di.driver_user_id = u.clerk_user_id
       WHERE u.clerk_user_id = ?
       LIMIT 1`,
      [driverUserId]
    ).catch(() => []);
    return {
      countryCode: String(marketRow?.country_code || 'ZW').trim().toUpperCase() === 'ZA' ? 'ZA' : 'ZW',
      baseCommissionRatePercent: baseRate,
      commissionRatePercent: baseRate,
      promotion: null,
    };
  }
}

export async function getCommissionWaiver({
  driverUserId,
  sourceType,
  sourceId,
  connection = null,
}) {
  try {
    const rows = await executor(connection)(
      `SELECT * FROM driver_commission_waivers
       WHERE driver_user_id = ? AND source_type = ? AND source_id = ?
       LIMIT 1`,
      [driverUserId, sourceType, String(sourceId)]
    );
    return rows[0] || null;
  } catch (error) {
    if (!isMissingPromotionSchema(error)) throw error;
    warnMissingSchema(error);
    return null;
  }
}

export async function recordCommissionWaiver({
  driverUserId,
  sourceType,
  sourceId,
  policy,
  fareAmount,
  currency,
  reason = 'market_commission_promotion',
  connection = null,
}) {
  if (!policy?.promotion || !(policy.baseCommissionRatePercent > policy.commissionRatePercent)) return null;
  const fare = normalizeMoney(fareAmount);
  const waivedAmount = normalizeMoney(
    fare * ((policy.baseCommissionRatePercent - policy.commissionRatePercent) / 100)
  );
  try {
    await executor(connection)(
      `INSERT INTO driver_commission_waivers (
         driver_user_id, source_type, source_id, country_code, promotion_id,
         base_commission_rate_percent, effective_commission_rate_percent,
         fare_amount, waived_amount, currency, reason
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
      [
        driverUserId,
        sourceType,
        String(sourceId),
        policy.countryCode,
        policy.promotion.id,
        policy.baseCommissionRatePercent,
        policy.commissionRatePercent,
        fare,
        waivedAmount,
        String(currency || (policy.countryCode === 'ZA' ? 'ZAR' : 'USD')).toUpperCase(),
        reason,
      ]
    );
    return getCommissionWaiver({ driverUserId, sourceType, sourceId, connection });
  } catch (error) {
    if (!isMissingPromotionSchema(error)) throw error;
    warnMissingSchema(error);
    return null;
  }
}
