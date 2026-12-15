DELETE rp
FROM role_permissions rp
JOIN roles r ON r.id = rp.role_id
JOIN permissions p ON p.id = rp.permission_id
WHERE r.slug = 'support_admin'
  AND p.key <> 'support.read';

INSERT IGNORE INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.key = 'support.read'
WHERE r.slug = 'support_admin';

DELETE other_assignment
FROM admin_user_roles other_assignment
JOIN admin_user_roles support_assignment
  ON support_assignment.admin_user_id = other_assignment.admin_user_id
JOIN roles support_role
  ON support_role.id = support_assignment.role_id
 AND support_role.slug = 'support_admin'
WHERE other_assignment.role_id <> support_assignment.role_id;
