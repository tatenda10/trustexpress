CREATE TABLE IF NOT EXISTS tawk_support_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_key VARCHAR(128) NOT NULL,
  event_type VARCHAR(80) NOT NULL,
  chat_id VARCHAR(128) NULL,
  user_id VARCHAR(191) NULL,
  payload_json LONGTEXT NOT NULL,
  received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_tawk_support_events_event_key (event_key),
  KEY idx_tawk_support_events_chat_id (chat_id),
  KEY idx_tawk_support_events_user_id (user_id),
  KEY idx_tawk_support_events_received_at (received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
