import { hasPermission } from '../lib/admin-rbac.js';

export function requirePermission(permissionKey) {
  return (req, res, next) => {
    if (!req.admin) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!hasPermission(req.admin, permissionKey)) {
      return res.status(403).json({ error: 'Insufficient permissions', required: permissionKey });
    }

    return next();
  };
}

export function requireAnyPermission(permissionKeys = []) {
  return (req, res, next) => {
    if (!req.admin) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const keys = Array.isArray(permissionKeys) ? permissionKeys.filter(Boolean) : [];
    if (!keys.some((permissionKey) => hasPermission(req.admin, permissionKey))) {
      return res.status(403).json({ error: 'Insufficient permissions', requiredAny: keys });
    }

    return next();
  };
}
