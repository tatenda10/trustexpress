CREATE TABLE IF NOT EXISTS support_agent_ratings (
  id BIGINT NOT NULL AUTO_INCREMENT,
  thread_id BIGINT NOT NULL,
  admin_user_id INT NOT NULL,
  user_id VARCHAR(255) NOT NULL,
  user_role ENUM('driver', 'passenger') NOT NULL,
  rating TINYINT NOT NULL,
  feedback VARCHAR(1000) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_support_agent_rating_thread (thread_id),
  KEY idx_support_agent_ratings_admin (admin_user_id, created_at),
  CONSTRAINT fk_support_agent_ratings_thread
    FOREIGN KEY (thread_id) REFERENCES support_threads(id) ON DELETE CASCADE,
  CONSTRAINT fk_support_agent_ratings_admin
    FOREIGN KEY (admin_user_id) REFERENCES admin_users(id) ON DELETE CASCADE,
  CONSTRAINT chk_support_agent_rating_value CHECK (rating BETWEEN 1 AND 5)
);
