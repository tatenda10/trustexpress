export const PERMISSION_CATALOG = [
  { key: 'overview.read', module: 'overview', name: 'Read Overview' },

  { key: 'drivers.read', module: 'drivers', name: 'Read Drivers' },
  { key: 'drivers.manage', module: 'drivers', name: 'Manage Drivers' },
  { key: 'drivers.delete', module: 'drivers', name: 'Delete Drivers' },

  { key: 'passengers.read', module: 'passengers', name: 'Read Passengers' },
  { key: 'passengers.manage', module: 'passengers', name: 'Manage Passengers' },
  { key: 'passengers.delete', module: 'passengers', name: 'Delete Passengers' },

  { key: 'verification.read', module: 'verification', name: 'Read Verification' },
  { key: 'verification.review', module: 'verification', name: 'Review Verification' },

  { key: 'ride_ops.read', module: 'ride_ops', name: 'Read Ride Operations' },
  { key: 'ride_ops.manage', module: 'ride_ops', name: 'Manage Ride Operations' },

  { key: 'live_map.read', module: 'live_map', name: 'Read Live Map' },

  { key: 'pricing.read', module: 'pricing', name: 'Read Pricing' },
  { key: 'pricing.manage', module: 'pricing', name: 'Manage Pricing' },

  { key: 'payouts.read', module: 'payouts', name: 'Read Payouts' },
  { key: 'payouts.manage', module: 'payouts', name: 'Manage Payouts' },

  { key: 'reports.read', module: 'reports', name: 'Read Reports' },

  { key: 'support.read', module: 'support', name: 'Open Support Inbox' },
  { key: 'support.assigned.read', module: 'support', name: 'View Assigned Tickets' },
  { key: 'support.all.read', module: 'support', name: 'View All Tickets' },
  { key: 'support.reply', module: 'support', name: 'Reply to Tickets' },
  { key: 'support.assign', module: 'support', name: 'Assign Support Agents' },
  { key: 'support.close', module: 'support', name: 'Close and Reopen Tickets' },
  { key: 'support.ratings.read', module: 'support', name: 'View Agent Ratings' },
  { key: 'support.manage', module: 'support', name: 'Manage Support' },

  { key: 'account_restrictions.read', module: 'account_restrictions', name: 'Read Account Restrictions' },
  { key: 'account_restrictions.manage', module: 'account_restrictions', name: 'Manage Account Restrictions' },

  { key: 'agents.read', module: 'agents', name: 'Read Agents' },
  { key: 'agents.manage', module: 'agents', name: 'Manage Agents' },

  { key: 'admin.users.read', module: 'admin', name: 'Read Admin Users' },
  { key: 'admin.users.manage', module: 'admin', name: 'Manage Admin Users' },
  { key: 'admin.roles.read', module: 'admin', name: 'Read Roles' },
  { key: 'admin.roles.manage', module: 'admin', name: 'Manage Roles' },

  { key: 'notifications.manage', module: 'notifications', name: 'Send Push Notifications' },
]

export const DEFAULT_ROLE_MAPPINGS = {
  // Full access — assign only to trusted owners/leads.
  super_admin: PERMISSION_CATALOG.map((item) => item.key),

  // Normal staff: day-to-day ops without user/role admin, finance config, or agent recruitment.
  admin: [
    'overview.read',
    'drivers.read',
    'passengers.read',
    'verification.read',
    'ride_ops.read',
    'live_map.read',
    'reports.read',
    'support.read',
    'account_restrictions.read',
    'notifications.manage',
  ],

  verification_admin: [
    'overview.read',
    'verification.read',
    'verification.review',
    'drivers.read',
  ],

  operations_admin: [
    'overview.read',
    'ride_ops.read',
    'ride_ops.manage',
    'live_map.read',
    'drivers.read',
    'passengers.read',
    'notifications.manage',
  ],

  // Support agents work only from the support inbox. User context is returned by the
  // support API itself, so they do not need access to the wider admin modules.
  support_admin: [
    'support.read',
    'support.assigned.read',
    'support.reply',
    'support.close',
    'support.ratings.read',
  ],

  finance_admin: [
    'overview.read',
    'pricing.read',
    'pricing.manage',
    'payouts.read',
    'payouts.manage',
    'reports.read',
  ],

  recruitment_admin: [
    'agents.read',
    'agents.manage',
    'verification.read',
    'drivers.read',
  ],
}
