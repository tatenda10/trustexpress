import { query } from '../db/connection.js';

export async function ensureDriverLiveTrackingTables() {
  try {
    await query(
      `CREATE TABLE IF NOT EXISTS driver_latest_locations (
         driver_user_id VARCHAR(191) NOT NULL,
         ride_request_id BIGINT NULL,
         hire_booking_id BIGINT NULL,
         latitude DECIMAL(10, 7) NOT NULL,
         longitude DECIMAL(10, 7) NOT NULL,
         raw_latitude DECIMAL(10, 7) NOT NULL,
         raw_longitude DECIMAL(10, 7) NOT NULL,
         accuracy_meters DECIMAL(8, 2) NULL,
         speed_mps DECIMAL(8, 2) NULL,
         heading_degrees DECIMAL(6, 2) NULL,
         device_recorded_at DATETIME(3) NULL,
         server_received_at DATETIME(3) NOT NULL,
         source VARCHAR(24) NOT NULL DEFAULT 'foreground',
         is_map_matched TINYINT(1) NOT NULL DEFAULT 0,
         sequence_number BIGINT NULL,
         updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         PRIMARY KEY (driver_user_id),
         KEY idx_driver_latest_ride (ride_request_id),
         KEY idx_driver_latest_hire (hire_booking_id),
         KEY idx_driver_latest_received (server_received_at)
       )`
    );
    await query(
      `CREATE TABLE IF NOT EXISTS driver_location_events (
         event_id CHAR(36) NOT NULL,
         driver_user_id VARCHAR(191) NOT NULL,
         passenger_user_id VARCHAR(191) NULL,
         ride_request_id BIGINT NULL,
         hire_booking_id BIGINT NULL,
         latitude DECIMAL(10, 7) NOT NULL,
         longitude DECIMAL(10, 7) NOT NULL,
         raw_latitude DECIMAL(10, 7) NOT NULL,
         raw_longitude DECIMAL(10, 7) NOT NULL,
         accuracy_meters DECIMAL(8, 2) NULL,
         speed_mps DECIMAL(8, 2) NULL,
         heading_degrees DECIMAL(6, 2) NULL,
         device_recorded_at DATETIME(3) NULL,
         server_received_at DATETIME(3) NOT NULL,
         emitted_at DATETIME(3) NULL,
         passenger_received_at DATETIME(3) NULL,
         acknowledged_at DATETIME(3) NULL,
         source VARCHAR(24) NOT NULL DEFAULT 'foreground',
         is_map_matched TINYINT(1) NOT NULL DEFAULT 0,
         created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
         PRIMARY KEY (event_id),
         KEY idx_driver_location_events_driver_time (driver_user_id, server_received_at),
         KEY idx_driver_location_events_ride_time (ride_request_id, server_received_at),
         KEY idx_driver_location_events_ack (acknowledged_at)
       )`
    );
  } catch (error) {
    console.error('[schema] driver live tracking tables check failed', error?.message || error);
  }
}
