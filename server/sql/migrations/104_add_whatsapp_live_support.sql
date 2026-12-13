ALTER TABLE support_threads
  ADD COLUMN channel VARCHAR(20) NOT NULL DEFAULT 'app' AFTER user_role,
  ADD COLUMN whatsapp_phone VARCHAR(32) NULL AFTER channel,
  ADD COLUMN assigned_admin_id INT NULL AFTER status,
  ADD COLUMN assigned_at TIMESTAMP NULL AFTER assigned_admin_id,
  ADD KEY idx_support_threads_assignment (assigned_admin_id, status, last_message_at),
  ADD KEY idx_support_threads_channel (channel),
  ADD CONSTRAINT fk_support_threads_assigned_admin
    FOREIGN KEY (assigned_admin_id) REFERENCES admin_users(id)
    ON DELETE SET NULL;

ALTER TABLE support_agent_settings
  ADD COLUMN auto_assignment_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER enabled;

DELETE rp
FROM role_permissions rp
JOIN roles r ON r.id = rp.role_id
JOIN permissions p ON p.id = rp.permission_id
WHERE r.slug = 'support_admin'
  AND p.key NOT IN ('support.read', 'ride_ops.read', 'drivers.read', 'passengers.read');

INSERT IGNORE INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p
  ON p.key IN ('support.read', 'ride_ops.read', 'drivers.read', 'passengers.read')
WHERE r.slug = 'support_admin';
