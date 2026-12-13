import { query } from '../db/connection.js';

export async function autoAssignSupportThread(threadId) {
  const [settings] = await query(
    `SELECT auto_assignment_enabled
     FROM support_agent_settings
     WHERE id = 1
     LIMIT 1`
  );
  if (!settings || Number(settings.auto_assignment_enabled) !== 1) return null;

  const [agent] = await query(
    `SELECT eligible.id, eligible.full_name, eligible.email, COUNT(open_thread.id) AS open_cases
     FROM (
       SELECT DISTINCT a.id, a.full_name, a.email
       FROM admin_users a
       LEFT JOIN admin_user_roles aur ON aur.admin_user_id = a.id
       LEFT JOIN roles r ON r.id = aur.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = aur.role_id
       LEFT JOIN permissions p ON p.id = rp.permission_id
       WHERE a.is_active = 1
         AND (a.role = 'super_admin' OR r.slug = 'support_admin')
     ) eligible
     LEFT JOIN support_threads open_thread
       ON open_thread.assigned_admin_id = eligible.id
      AND open_thread.status = 'open'
     GROUP BY eligible.id, eligible.full_name, eligible.email
     ORDER BY open_cases ASC, eligible.id ASC
     LIMIT 1`
  );
  if (!agent) return null;

  const result = await query(
    `UPDATE support_threads
     SET assigned_admin_id = ?,
         assigned_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND assigned_admin_id IS NULL`,
    [agent.id, threadId]
  );
  if (!Number(result?.affectedRows || 0)) return null;
  return {
    id: Number(agent.id),
    fullName: agent.full_name || null,
    email: agent.email || null,
  };
}
