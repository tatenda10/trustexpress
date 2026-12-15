import { Router } from 'express';
import { query } from '../db/connection.js';
import { requireAdminAuth } from '../middleware/adminAuth.js';
import { requireAnyPermission, requirePermission } from '../middleware/requirePermission.js';
import { hasPermission } from '../lib/admin-rbac.js';
import { getUserById, toAppUser } from '../lib/users.js';
import {
  assignSupportThread,
  autoCloseInactiveSupportThreads,
  createSupportMessage,
  deleteSupportThread,
  getSupportThreadById,
  listSupportMessages,
  listSupportThreads,
  pruneEmptySupportThreads,
  searchSupportThreadIdsByMessage,
  shapeSupportMessage,
  shapeSupportThread,
  updateSupportThreadStatus,
} from '../lib/support-chat.js';
import { sendList as sendWhatsAppList, sendText as sendWhatsAppText } from '../lib/whatsapp/cloud-api.js';
import { emitSupportChatMessageToUser } from '../lib/realtime.js';
import { sendExpoPushNotifications } from '../lib/push.js';
import {
  generateSupportAgentReply,
  getSupportAgentSettings,
  markSupportAgentTested,
  updateSupportAgentSettings,
} from '../lib/support-agent.js';
import { DEFAULT_SUPPORT_AGENT_SECTIONS } from '../lib/support-agent-training.js';

const router = Router();

function canViewSupportThread(admin, thread) {
  if (hasPermission(admin, 'support.all.read')) return true;
  return hasPermission(admin, 'support.assigned.read')
    && Number(thread?.assigned_admin_id ?? thread?.assignedAdminId) === Number(admin?.id);
}

function hideSupportRatings(admin, thread) {
  if (!thread || hasPermission(admin, 'support.ratings.read')) return thread;
  return {
    ...thread,
    supportRating: null,
    assignedAgent: thread.assignedAgent ? {
      ...thread.assignedAgent,
      averageRating: null,
      ratingCount: 0,
    } : null,
  };
}

function getSupportWhatsAppPhone(thread) {
  if (String(thread?.channel || '') !== 'whatsapp' && !String(thread?.user_id || '').startsWith('whatsapp:')) {
    return null;
  }
  return String(thread?.whatsapp_phone || String(thread?.user_id || '').replace(/^whatsapp:/, '')).replace(/\D/g, '') || null;
}

function getAssignedAgentName(thread) {
  return String(thread?.assigned_admin_name || '').trim()
    || String(thread?.assigned_admin_email || '').trim()
    || 'your support agent';
}

async function notifyWhatsAppAgentJoined(thread) {
  const phone = getSupportWhatsAppPhone(thread);
  if (!phone || !thread?.assigned_admin_id) return;
  await sendWhatsAppText(phone, `Hey, your agent ${getAssignedAgentName(thread)} has joined the chat.`);
}

async function requestWhatsAppAgentRating(thread) {
  const phone = getSupportWhatsAppPhone(thread);
  if (!phone || !thread?.assigned_admin_id) return;
  const agentName = getAssignedAgentName(thread);
  await sendWhatsAppList(
    phone,
    `Your support conversation has been closed. How would you rate ${agentName}?`,
    'Rate your agent',
    [5, 4, 3, 2, 1].map((rating) => ({
      id: `support_rating:${thread.id}:${rating}`,
      title: `${rating} star${rating === 1 ? '' : 's'}`,
      description: rating === 5 ? 'Excellent support' : rating === 1 ? 'Poor support' : undefined,
    }))
  );
}

async function enrichThread(row) {
  const thread = shapeSupportThread(row);
  try {
    const clerkUser = await getUserById(thread.userId);
    const appUser = toAppUser(clerkUser);
    return {
      ...thread,
      user: {
        id: appUser.id,
        email: appUser.email || null,
        firstName: appUser.first_name || null,
        lastName: appUser.last_name || null,
        fullName: [appUser.first_name, appUser.last_name].filter(Boolean).join(' ').trim() || null,
        role: appUser.role,
        phoneNumber: appUser.phone_number || null,
      },
    };
  } catch {
    try {
      const [mysqlUser] = await query(
        `SELECT clerk_user_id, email, first_name, last_name, role, phone_number, registration_source
         FROM users
         WHERE clerk_user_id = ?
         LIMIT 1`,
        [thread.userId]
      );
      if (mysqlUser) {
        return {
          ...thread,
          user: {
            id: mysqlUser.clerk_user_id,
            email: mysqlUser.email || null,
            firstName: mysqlUser.first_name || null,
            lastName: mysqlUser.last_name || null,
            fullName: [mysqlUser.first_name, mysqlUser.last_name].filter(Boolean).join(' ').trim() || null,
            role: mysqlUser.role || thread.userRole,
            phoneNumber: mysqlUser.phone_number || null,
            registrationSource: mysqlUser.registration_source || null,
          },
        };
      }
    } catch {
      // Fall through to the raw support user id.
    }
    return {
      ...thread,
      user: {
        id: thread.userId,
        email: null,
        firstName: null,
        lastName: null,
        fullName: null,
        role: thread.userRole,
        phoneNumber: null,
      },
    };
  }
}

// Read-only agent status for inbox badge; mutating routes stay on support.manage.
router.get('/agent/settings', requireAdminAuth, requirePermission('support.read'), async (req, res) => {
  try {
    const settings = await getSupportAgentSettings();
    return res.json({
      settings,
      trainingSections: DEFAULT_SUPPORT_AGENT_SECTIONS.map((section) => ({
        title: section.title,
        questions: section.items.map(([question]) => question),
      })),
    });
  } catch (err) {
    console.error('GET /api/admin/support/agent/settings', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.put('/agent/settings', requireAdminAuth, requirePermission('support.manage'), async (req, res) => {
  try {
    const settings = await updateSupportAgentSettings({
      enabled: req.body?.enabled,
      autoAssignmentEnabled: req.body?.autoAssignmentEnabled,
      provider: req.body?.provider,
      model: req.body?.model,
      systemPrompt: req.body?.systemPrompt,
      trainingContent: req.body?.trainingContent,
      adminUserId: req.admin.id,
    });
    return res.json({ settings });
  } catch (err) {
    console.error('PUT /api/admin/support/agent/settings', err);
    return res.status(500).json({ error: err?.message || 'Server error' });
  }
});

router.post('/agent/test', requireAdminAuth, requirePermission('support.manage'), async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();
    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    const reply = await generateSupportAgentReply({
      thread: {
        id: 'test',
        user_id: 'test-user',
        user_role: String(req.body?.userRole || 'passenger').trim().toLowerCase() === 'driver' ? 'driver' : 'passenger',
      },
      messages: [],
      testMessage: message,
    });

    await markSupportAgentTested();
    return res.json({ reply });
  } catch (err) {
    console.error('POST /api/admin/support/agent/test', err);
    return res.status(500).json({ error: err?.message || 'Server error' });
  }
});

router.get('/threads', requireAdminAuth, requirePermission('support.read'), async (req, res) => {
  try {
    await autoCloseInactiveSupportThreads();
    await pruneEmptySupportThreads();
    const status = String(req.query.status || 'all').toLowerCase();
    const filter = String(req.query.filter || 'all').toLowerCase();
    const assignment = String(req.query.assignment || 'all').toLowerCase();
    const search = String(req.query.q || '').trim().toLowerCase();
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(5, Number.parseInt(req.query.pageSize, 10) || 10));
    let threads = await listSupportThreads();
    if (hasPermission(req.admin, 'support.all.read')) {
      // Full inbox access; filters below still apply.
    } else if (hasPermission(req.admin, 'support.assigned.read')) {
      threads = threads.filter((thread) => Number(thread.assignedAdminId) === Number(req.admin.id));
    } else {
      threads = [];
    }
    if (status === 'open' || status === 'closed') {
      threads = threads.filter((thread) => thread.status === status);
    }
    if (filter === 'new') {
      threads = threads.filter((thread) => thread.latestSenderType !== 'admin');
    }
    if (filter === 'waiting_admin') {
      threads = threads.filter((thread) => thread.status === 'open' && thread.latestSenderType !== 'admin');
    }
    if (filter === 'replied') {
      threads = threads.filter((thread) => thread.latestSenderType === 'admin');
    }
    if (assignment === 'mine') {
      threads = threads.filter((thread) => Number(thread.assignedAdminId) === Number(req.admin.id));
    } else if (assignment === 'unassigned') {
      threads = threads.filter((thread) => !thread.assignedAdminId);
    }
    const enriched = (await Promise.all(threads.map(enrichThread)))
      .map((thread) => hideSupportRatings(req.admin, thread));
    let filteredThreads = enriched;

    if (search) {
      const matchingThreadIds = new Set(await searchSupportThreadIdsByMessage(search));
      filteredThreads = enriched.filter((thread) => {
        const fullName = String(thread.user?.fullName || '').toLowerCase();
        const email = String(thread.user?.email || '').toLowerCase();
        const phone = String(thread.user?.phoneNumber || '').toLowerCase();
        const userId = String(thread.userId || '').toLowerCase();
        const latestMessage = String(thread.latestMessage || '').toLowerCase();
        return (
          fullName.includes(search) ||
          email.includes(search) ||
          phone.includes(search) ||
          userId.includes(search) ||
          latestMessage.includes(search) ||
          matchingThreadIds.has(Number(thread.id))
        );
      });
    }

    const total = filteredThreads.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIndex = (safePage - 1) * pageSize;
    const pagedThreads = filteredThreads.slice(startIndex, startIndex + pageSize);

    return res.json({
      threads: pagedThreads,
      pagination: {
        total,
        page: safePage,
        pageSize,
        totalPages,
      },
      summary: {
        open: filteredThreads.filter((thread) => thread.status === 'open').length,
        closed: filteredThreads.filter((thread) => thread.status === 'closed').length,
        new: filteredThreads.filter((thread) => thread.latestSenderType !== 'admin').length,
      },
    });
  } catch (err) {
    console.error('GET /api/admin/support/threads', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/threads/:threadId/messages', requireAdminAuth, requirePermission('support.read'), async (req, res) => {
  try {
    await autoCloseInactiveSupportThreads();
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) {
      return res.status(400).json({ error: 'Valid threadId required' });
    }

    const threadRow = await getSupportThreadById(threadId);
    if (!threadRow) {
      return res.status(404).json({ error: 'Support thread not found' });
    }
    if (!canViewSupportThread(req.admin, threadRow)) {
      return res.status(403).json({ error: 'This support ticket is not assigned to you' });
    }

    const [thread, messages] = await Promise.all([
      enrichThread(threadRow).then((thread) => hideSupportRatings(req.admin, thread)),
      listSupportMessages(threadId),
    ]);

    return res.json({
      thread,
      messages: messages.map(shapeSupportMessage),
    });
  } catch (err) {
    console.error('GET /api/admin/support/threads/:threadId/messages', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/agents', requireAdminAuth, requireAnyPermission(['support.assign', 'support.ratings.read']), async (req, res) => {
  try {
    const rows = await query(
      `SELECT a.id, a.full_name, a.email,
              AVG(sar.rating) AS average_rating,
              COUNT(DISTINCT sar.id) AS rating_count
       FROM admin_users a
       LEFT JOIN admin_user_roles aur ON aur.admin_user_id = a.id
       LEFT JOIN roles r ON r.id = aur.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = aur.role_id
       LEFT JOIN permissions p ON p.id = rp.permission_id
       LEFT JOIN support_agent_ratings sar ON sar.admin_user_id = a.id
       WHERE a.is_active = 1
         AND (a.role = 'super_admin' OR r.slug = 'support_admin')
       GROUP BY a.id, a.full_name, a.email
       ORDER BY a.full_name ASC, a.email ASC`
    );
    const canViewRatings = hasPermission(req.admin, 'support.ratings.read');
    return res.json({ agents: rows.map((row) => ({
      id: Number(row.id),
      fullName: row.full_name || null,
      email: row.email || null,
      averageRating: canViewRatings && row.average_rating !== null ? Number(row.average_rating) : null,
      ratingCount: canViewRatings ? Number(row.rating_count || 0) : 0,
    })) });
  } catch (err) {
    console.error('GET /api/admin/support/agents', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/threads/:threadId/assignment', requireAdminAuth, requirePermission('support.assign'), async (req, res) => {
  try {
    const threadId = Number(req.params.threadId);
    const requestedAdminId = req.body?.adminUserId;
    const adminUserId = requestedAdminId === null || requestedAdminId === '' ? null : Number(requestedAdminId);
    if (!Number.isFinite(threadId) || threadId <= 0) {
      return res.status(400).json({ error: 'Valid threadId required' });
    }
    if (adminUserId !== null && (!Number.isFinite(adminUserId) || adminUserId <= 0)) {
      return res.status(400).json({ error: 'Valid adminUserId required' });
    }
    if (adminUserId !== null) {
      const [eligible] = await query(
        `SELECT DISTINCT a.id
         FROM admin_users a
         LEFT JOIN admin_user_roles aur ON aur.admin_user_id = a.id
         LEFT JOIN roles r ON r.id = aur.role_id
         LEFT JOIN role_permissions rp ON rp.role_id = aur.role_id
         LEFT JOIN permissions p ON p.id = rp.permission_id
         WHERE a.id = ? AND a.is_active = 1
           AND (a.role = 'super_admin' OR r.slug = 'support_admin')
         LIMIT 1`,
        [adminUserId]
      );
      if (!eligible) return res.status(400).json({ error: 'Selected admin is not an active support agent' });
    }
    const existing = await getSupportThreadById(threadId);
    if (!existing) return res.status(404).json({ error: 'Support thread not found' });
    if (!canViewSupportThread(req.admin, existing)) {
      return res.status(403).json({ error: 'You cannot assign this support ticket' });
    }
    const updated = await assignSupportThread(threadId, adminUserId);
    if (adminUserId && Number(existing.assigned_admin_id || 0) !== Number(adminUserId)) {
      try {
        await notifyWhatsAppAgentJoined(updated);
      } catch (whatsappError) {
        console.error('Failed to send WhatsApp support assignment', whatsappError);
      }
    }
    return res.json({ thread: hideSupportRatings(req.admin, await enrichThread(updated)) });
  } catch (err) {
    console.error('PATCH /api/admin/support/threads/:threadId/assignment', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/threads/:threadId/messages', requireAdminAuth, requirePermission('support.reply'), async (req, res) => {
  try {
    const threadId = Number(req.params.threadId);
    const message = String(req.body?.message || '').trim();
    const attachmentUrl = String(req.body?.attachmentUrl || req.body?.attachment_url || '').trim();
    if (!Number.isFinite(threadId) || threadId <= 0) {
      return res.status(400).json({ error: 'Valid threadId required' });
    }
    if (!message && !attachmentUrl) {
      return res.status(400).json({ error: 'message or photo is required' });
    }

    let threadRow = await getSupportThreadById(threadId);
    if (!threadRow) {
      return res.status(404).json({ error: 'Support thread not found' });
    }
    if (!canViewSupportThread(req.admin, threadRow)) {
      return res.status(403).json({ error: 'This support ticket is not assigned to you' });
    }

    if (!threadRow.assigned_admin_id) {
      await assignSupportThread(threadId, req.admin.id);
      threadRow = await getSupportThreadById(threadId);
      try {
        await notifyWhatsAppAgentJoined(threadRow);
      } catch (whatsappError) {
        console.error('Failed to send WhatsApp support assignment', whatsappError);
      }
    }

    const created = await createSupportMessage({
      threadId,
      senderType: 'admin',
      adminUserId: req.admin.id,
      message,
      attachmentUrl,
    });
    const messageRecord = shapeSupportMessage(created);

    emitSupportChatMessageToUser(threadRow.user_id, {
      threadId,
      messageRecord,
    });

    let deliveryWarning = null;
    if (String(threadRow.channel || '') === 'whatsapp' || String(threadRow.user_id || '').startsWith('whatsapp:')) {
      const whatsappPhone = String(threadRow.whatsapp_phone || threadRow.user_id.replace(/^whatsapp:/, '')).replace(/\D/g, '');
      if (whatsappPhone && message) {
        try {
          await sendWhatsAppText(whatsappPhone, message);
        } catch (whatsappError) {
          console.error('Failed to send support reply to WhatsApp', whatsappError);
          deliveryWarning = 'Reply was saved, but WhatsApp delivery failed.';
        }
      }
    }

    try {
      const clerkUser = await getUserById(threadRow.user_id);
      const pushToken = String(clerkUser?.privateMetadata?.pushToken || '').trim();
      if (pushToken) {
        const pushBody = message
          || (attachmentUrl ? 'Support sent a photo.' : 'Support sent a new message.');
        await sendExpoPushNotifications({
          to: pushToken,
          title: 'Support replied',
          body: pushBody.length > 100 ? `${pushBody.slice(0, 97)}...` : pushBody,
          data: {
            type: 'support_chat',
            threadId,
          },
        });
      }
    } catch (pushError) {
      console.error('Failed to send support reply push', pushError);
    }

    return res.status(201).json({ messageRecord, deliveryWarning });
  } catch (err) {
    console.error('POST /api/admin/support/threads/:threadId/messages', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/threads/:threadId/status', requireAdminAuth, requirePermission('support.close'), async (req, res) => {
  try {
    const threadId = Number(req.params.threadId);
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (!Number.isFinite(threadId) || threadId <= 0) {
      return res.status(400).json({ error: 'Valid threadId required' });
    }
    if (!['open', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'status must be open or closed' });
    }

    const threadRow = await getSupportThreadById(threadId);
    if (!threadRow) {
      return res.status(404).json({ error: 'Support thread not found' });
    }
    if (!canViewSupportThread(req.admin, threadRow)) {
      return res.status(403).json({ error: 'This support ticket is not assigned to you' });
    }

    const updated = await updateSupportThreadStatus(threadId, status);
    if (status === 'closed' && String(threadRow.status || '') !== 'closed' && !updated?.support_rating) {
      try {
        await requestWhatsAppAgentRating(updated);
      } catch (whatsappError) {
        console.error('Failed to send WhatsApp support rating request', whatsappError);
      }
    }
    const enriched = hideSupportRatings(req.admin, await enrichThread(updated));
    return res.json({ thread: enriched });
  } catch (err) {
    console.error('PATCH /api/admin/support/threads/:threadId/status', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/threads/:threadId', requireAdminAuth, requirePermission('support.manage'), async (req, res) => {
  try {
    const threadId = Number(req.params.threadId);
    if (!Number.isFinite(threadId) || threadId <= 0) {
      return res.status(400).json({ error: 'Valid threadId required' });
    }

    const threadRow = await getSupportThreadById(threadId);
    if (!threadRow) {
      return res.status(404).json({ error: 'Support thread not found' });
    }
    if (!canViewSupportThread(req.admin, threadRow)) {
      return res.status(403).json({ error: 'This support ticket is not assigned to you' });
    }

    await deleteSupportThread(threadId);
    return res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/support/threads/:threadId', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

export default router;
