CREATE TABLE IF NOT EXISTS pricing_zone_state (
  zone_key VARCHAR(48) PRIMARY KEY,
  multiplier DECIMAL(4,2) NOT NULL DEFAULT 1.00,
  request_count INT UNSIGNED NOT NULL,
  available_count INT UNSIGNED NOT NULL,
  calculated_at DATETIME NOT NULL
);
