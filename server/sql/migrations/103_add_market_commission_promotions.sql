CREATE TABLE IF NOT EXISTS market_commission_promotions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  country_code CHAR(2) NOT NULL,
  label VARCHAR(160) NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  commission_rate_percent DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  starts_at DATETIME NOT NULL,
  ends_at DATETIME NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_market_commission_promotion_country (country_code),
  KEY idx_market_commission_promotion_active (enabled, starts_at, ends_at)
);

CREATE TABLE IF NOT EXISTS driver_commission_waivers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  driver_user_id VARCHAR(191) NOT NULL,
  source_type VARCHAR(64) NOT NULL,
  source_id VARCHAR(191) NOT NULL,
  country_code CHAR(2) NOT NULL,
  promotion_id BIGINT UNSIGNED NULL,
  base_commission_rate_percent DECIMAL(5,2) NOT NULL,
  effective_commission_rate_percent DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  fare_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  waived_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  currency VARCHAR(8) NOT NULL,
  reason VARCHAR(191) NOT NULL,
  waived_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_driver_commission_waiver_source (driver_user_id, source_type, source_id),
  KEY idx_driver_commission_waiver_promotion (promotion_id),
  KEY idx_driver_commission_waiver_country_time (country_code, waived_at)
);

INSERT IGNORE INTO market_commission_promotions (
  country_code,
  label,
  enabled,
  commission_rate_percent,
  starts_at,
  ends_at
) VALUES (
  'ZA',
  'South Africa six-month commission-free launch',
  1,
  0.00,
  CURRENT_TIMESTAMP,
  DATE_ADD(CURRENT_TIMESTAMP, INTERVAL 6 MONTH)
);
