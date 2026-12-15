INSERT IGNORE INTO permissions (`key`, module, name, description)
VALUES
  ('support.assigned.read', 'support', 'View Assigned Tickets', 'View support tickets assigned to the signed-in agent'),
  ('support.all.read', 'support', 'View All Tickets', 'View all assigned and unassigned support tickets'),
  ('support.reply', 'support', 'Reply to Tickets', 'Send support replies to passengers and drivers'),
  ('support.assign', 'support', 'Assign Support Agents', 'Assign and reassign support conversations'),
  ('support.close', 'support', 'Close and Reopen Tickets', 'Close or reopen support conversations'),
  ('support.ratings.read', 'support', 'View Agent Ratings', 'View support-agent rating averages and conversation ratings');

UPDATE permissions
SET name = 'Open Support Inbox',
    description = 'Open the support module; ticket visibility is controlled separately'
WHERE `key` = 'support.read';

INSERT IGNORE INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p
  ON p.`key` IN (
    'support.read',
    'support.assigned.read',
    'support.reply',
    'support.close',
    'support.ratings.read'
  )
WHERE r.slug = 'support_admin';

UPDATE admin_sessions s
JOIN admin_user_roles aur ON aur.admin_user_id = s.admin_user_id
JOIN roles r ON r.id = aur.role_id AND r.slug = 'support_admin'
SET s.revoked_at = CURRENT_TIMESTAMP
WHERE s.revoked_at IS NULL;
