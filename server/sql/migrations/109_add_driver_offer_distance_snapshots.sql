SET @driver_lat_at_offer_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ride_request_driver_responses'
    AND COLUMN_NAME = 'driver_lat_at_offer'
);
SET @driver_lat_at_offer_sql = IF(
  @driver_lat_at_offer_exists = 0,
  'ALTER TABLE ride_request_driver_responses ADD COLUMN driver_lat_at_offer DECIMAL(10,7) NULL DEFAULT NULL AFTER last_seen_at_offer',
  'SELECT 1'
);
PREPARE driver_lat_at_offer_stmt FROM @driver_lat_at_offer_sql;
EXECUTE driver_lat_at_offer_stmt;
DEALLOCATE PREPARE driver_lat_at_offer_stmt;

SET @driver_lng_at_offer_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ride_request_driver_responses'
    AND COLUMN_NAME = 'driver_lng_at_offer'
);
SET @driver_lng_at_offer_sql = IF(
  @driver_lng_at_offer_exists = 0,
  'ALTER TABLE ride_request_driver_responses ADD COLUMN driver_lng_at_offer DECIMAL(10,7) NULL DEFAULT NULL AFTER driver_lat_at_offer',
  'SELECT 1'
);
PREPARE driver_lng_at_offer_stmt FROM @driver_lng_at_offer_sql;
EXECUTE driver_lng_at_offer_stmt;
DEALLOCATE PREPARE driver_lng_at_offer_stmt;

SET @straight_line_distance_km_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ride_request_driver_responses'
    AND COLUMN_NAME = 'straight_line_distance_km'
);
SET @straight_line_distance_km_sql = IF(
  @straight_line_distance_km_exists = 0,
  'ALTER TABLE ride_request_driver_responses ADD COLUMN straight_line_distance_km DECIMAL(10,3) NULL DEFAULT NULL AFTER driver_lng_at_offer',
  'SELECT 1'
);
PREPARE straight_line_distance_km_stmt FROM @straight_line_distance_km_sql;
EXECUTE straight_line_distance_km_stmt;
DEALLOCATE PREPARE straight_line_distance_km_stmt;

SET @road_distance_km_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ride_request_driver_responses'
    AND COLUMN_NAME = 'road_distance_km'
);
SET @road_distance_km_sql = IF(
  @road_distance_km_exists = 0,
  'ALTER TABLE ride_request_driver_responses ADD COLUMN road_distance_km DECIMAL(10,3) NULL DEFAULT NULL AFTER straight_line_distance_km',
  'SELECT 1'
);
PREPARE road_distance_km_stmt FROM @road_distance_km_sql;
EXECUTE road_distance_km_stmt;
DEALLOCATE PREPARE road_distance_km_stmt;

SET @road_duration_minutes_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ride_request_driver_responses'
    AND COLUMN_NAME = 'road_duration_minutes'
);
SET @road_duration_minutes_sql = IF(
  @road_duration_minutes_exists = 0,
  'ALTER TABLE ride_request_driver_responses ADD COLUMN road_duration_minutes SMALLINT UNSIGNED NULL DEFAULT NULL AFTER road_distance_km',
  'SELECT 1'
);
PREPARE road_duration_minutes_stmt FROM @road_duration_minutes_sql;
EXECUTE road_duration_minutes_stmt;
DEALLOCATE PREPARE road_duration_minutes_stmt;

SET @road_distance_source_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ride_request_driver_responses'
    AND COLUMN_NAME = 'road_distance_source'
);
SET @road_distance_source_sql = IF(
  @road_distance_source_exists = 0,
  'ALTER TABLE ride_request_driver_responses ADD COLUMN road_distance_source VARCHAR(24) NULL DEFAULT NULL AFTER road_duration_minutes',
  'SELECT 1'
);
PREPARE road_distance_source_stmt FROM @road_distance_source_sql;
EXECUTE road_distance_source_stmt;
DEALLOCATE PREPARE road_distance_source_stmt;
