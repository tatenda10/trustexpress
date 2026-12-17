import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { getUserStore } from '../lib/user-store.js';
import { deleteEndUserAccount } from '../lib/account-deletion.js';
import { getUserById, mergePrivateMetadata, normalizeRole, setRoleForUser, toAppUser } from '../lib/users.js';
import { attachDriverToAgentInvite, attachPassengerToAgentInvite } from '../lib/agent-invites.js';
import { attachPassengerPeerReferral } from '../lib/passenger-referrals.js';
import { getPassengerVerificationFromMysql } from '../lib/passenger-verification-mysql.js';
import { upsertClerkUserToMysql } from '../lib/user-sync.js';
import { emitSupportChatMessageToUser } from '../lib/realtime.js';
import {
  autoCloseInactiveSupportThreads,
  createSupportMessage,
  getOrCreateSupportThreadForUser,
  getSupportThreadById,
  getSupportThreadForUser,
  listSupportMessages,
  shapeSupportMessage,
  shapeSupportThread,
} from '../lib/support-chat.js';
import { generateSupportAgentReply, getSupportAgentSettings } from '../lib/support-agent.js';
import { sendExpoPushNotifications } from '../lib/push.js';
import { normalizeLookupIdentifier } from '../lib/phone-number.js';
import { getServiceAreaForCoordinateFromDb } from '../lib/service-area.js';
import { query } from '../db/connection.js';
import {
  buildTawkWidgetHtml,
  createTawkSessionToken,
  getTawkConfig,
  getTawkWebhookEventDetails,
  verifyTawkSessionToken,
  verifyTawkWebhookSignature,
} from '../lib/tawk-support.js';

const router = Router();

function requestsHumanSupport(message) {
  const text = String(message || '').trim().toLowerCase();
  if (!text) return false;
  return /(live|human|real|actual)\s+(agent|person|support)|transfer\s+(me\s+)?to\s+(an?\s+)?(agent|human|person)|speak\s+(to|with)\s+(an?\s+)?(agent|human|person)|talk\s+(to|with)\s+(an?\s+)?(agent|human|person)/i.test(text);
}

function inferAccountCountryFromPhone(phoneNumber) {
  const digits = String(phoneNumber || '').replace(/\D/g, '');
  if (digits.startsWith('263')) return 'ZW';
  if (digits.startsWith('27')) return 'ZA';
  return null;
}

async function normalizeRegistrationCity(input = {}) {
  const latitude = Number(input.registrationLatitude ?? input.latitude);
  const longitude = Number(input.registrationLongitude ?? input.longitude);
  const coordinate = Number.isFinite(latitude) && Number.isFinite(longitude)
    ? { latitude, longitude }
    : null;
  const serviceArea = coordinate ? await getServiceAreaForCoordinateFromDb(coordinate) : null;
  const rawCity = String(input.registrationCity || input.city || '').trim();
  const city = serviceArea?.label || rawCity.slice(0, 80);

  const countryCode = String(input.registrationCountryCode || input.countryCode || '').trim().slice(0, 2).toUpperCase();
  if (!city && !countryCode) return null;

  return {
    city: city || null,
    countryCode: ['ZA', 'ZW'].includes(countryCode) ? countryCode : 'ZW',
    latitude: coordinate ? latitude : null,
    longitude: coordinate ? longitude : null,
    source: String(input.registrationSource || 'device_location').trim().slice(0, 40) || 'device_location',
  };
}

async function saveRegistrationCity(userId, registrationCity) {
  if (!userId || !registrationCity?.countryCode) return;
  await query(
    `UPDATE users
     SET registration_city = ?,
         registration_country_code = ?,
         registration_lat = ?,
         registration_lng = ?,
         registration_source = ?,
         registration_detected_at = COALESCE(registration_detected_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     WHERE clerk_user_id = ?
       AND (registration_country_code IS NULL OR registration_country_code = '' OR ? = 'manual_country_selection')`,
    [
      registrationCity.city,
      registrationCity.countryCode,
      registrationCity.latitude,
      registrationCity.longitude,
      registrationCity.source,
      userId,
      registrationCity.source,
    ]
  );
}

router.post('/lookup-role', async (req, res) => {
  try {
    const identifier = normalizeLookupIdentifier(req.body?.identifier);
    if (!identifier) {
      return res.status(400).json({ error: 'identifier is required' });
    }

    const clerkClient = getUserStore();
    let users = [];
    if (identifier.includes('@')) {
      const list = await clerkClient.users.getUserList({ emailAddress: [identifier], limit: 10 });
      users = list.data || [];
    } else {
      const list = await clerkClient.users.getUserList({ phoneNumber: [identifier], limit: 10 });
      users = list.data || [];
    }

    const user = users.find(Boolean);
    if (!user) {
      return res.json({ exists: false, role: null });
    }

    return res.json({
      exists: true,
      role: normalizeRole(user.publicMetadata?.role),
    });
  } catch (err) {
    console.error('POST /api/users/lookup-role', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.userId);
    const appUser = toAppUser(user);
    await upsertClerkUserToMysql(user);

    // MySQL is the durable role source. Clerk metadata can briefly lag or get cleared,
    // which used to make /me report "passenger" for real drivers and trigger client sign-out.
    const [mysqlUser] = await query(
      `SELECT role, registration_country_code, registration_city
       FROM users
       WHERE clerk_user_id = ?
       LIMIT 1`,
      [req.userId]
    );
    const mysqlRole = normalizeRole(mysqlUser?.role);
    const resolvedRole = mysqlRole === 'driver' ? 'driver' : appUser.role;
    if (resolvedRole === 'driver' && appUser.role !== 'driver') {
      setRoleForUser(req.userId, 'driver').catch((error) => {
        console.warn('[users.me] failed to repair Clerk driver role', {
          userId: req.userId,
          message: error?.message || String(error),
        });
      });
    }

    const resolvedUser = {
      ...appUser,
      role: resolvedRole,
      registrationCountryCode: mysqlUser?.registration_country_code || null,
      registrationCity: mysqlUser?.registration_city || null,
      publicMetadata: {
        ...(appUser.publicMetadata || {}),
        role: resolvedRole,
      },
    };

    if (resolvedRole !== 'passenger') {
      return res.json(resolvedUser);
    }

    const verification = await getPassengerVerificationFromMysql(req.userId);
    return res.json({
      ...resolvedUser,
      ...verification,
    });
  } catch (err) {
    console.error('GET /api/users/me', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.put('/me/location', requireAuth, async (req, res) => {
  try {
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);
    const accuracy = req.body?.accuracy == null ? null : Number(req.body.accuracy);

    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      return res.status(400).json({ error: 'Valid latitude is required' });
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'Valid longitude is required' });
    }
    if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0)) {
      return res.status(400).json({ error: 'Location accuracy must be a positive number' });
    }

    const [user] = await query(
      `SELECT role
       FROM users
       WHERE clerk_user_id = ?
       LIMIT 1`,
      [req.userId]
    );
    if (!user || normalizeRole(user.role) !== 'passenger') {
      return res.status(403).json({ error: 'Passenger account required' });
    }

    await query(
      `UPDATE users
       SET last_location_lat = ?,
           last_location_lng = ?,
           last_location_accuracy_meters = ?,
           last_location_recorded_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE clerk_user_id = ?`,
      [latitude, longitude, accuracy === null ? null : Math.min(accuracy, 999999.99), req.userId]
    );

    return res.json({
      ok: true,
      location: {
        latitude,
        longitude,
        accuracyMeters: accuracy,
        recordedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('PUT /api/users/me/location', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/register', requireAuth, async (req, res) => {
  try {
    const { role, inviteToken, referrerEmail } = req.body || {};
    const requestedRole = normalizeRole(role);
    let registrationCity = await normalizeRegistrationCity(req.body || {});
    const acceptTermsAndPrivacy = req.body?.acceptTermsAndPrivacy === true;
    const [existingMysqlUser] = await query(
      `SELECT role, registration_country_code, registration_city, phone_number
       FROM users
       WHERE clerk_user_id = ?
       LIMIT 1`,
      [req.userId]
    );
    const existingCountryCode = ['ZA', 'ZW'].includes(String(existingMysqlUser?.registration_country_code || '').toUpperCase())
      ? String(existingMysqlUser.registration_country_code).toUpperCase()
      : inferAccountCountryFromPhone(existingMysqlUser?.phone_number);
    if (registrationCity?.source !== 'manual_country_selection' && existingCountryCode) {
      const coordinate = Number.isFinite(Number(registrationCity?.latitude))
        && Number.isFinite(Number(registrationCity?.longitude))
        ? { latitude: Number(registrationCity.latitude), longitude: Number(registrationCity.longitude) }
        : null;
      const matchingArea = coordinate
        ? await getServiceAreaForCoordinateFromDb(coordinate, existingCountryCode)
        : null;
      registrationCity = {
        ...registrationCity,
        countryCode: existingCountryCode,
        city: matchingArea?.label || existingMysqlUser?.registration_city || null,
        latitude: matchingArea ? coordinate.latitude : null,
        longitude: matchingArea ? coordinate.longitude : null,
      };
    }
    if (normalizeRole(existingMysqlUser?.role) === 'driver' && requestedRole !== 'driver') {
      return res.status(409).json({
        error: 'This account is already registered as a driver. Please use a different account for passenger access.',
        code: 'DRIVER_ACCOUNT_DETECTED',
        role: 'driver',
      });
    }
    await setRoleForUser(req.userId, requestedRole);
    if (acceptTermsAndPrivacy && registrationCity?.countryCode === 'ZA') {
      await mergePrivateMetadata(req.userId, {
        termsAndPrivacyAcceptedAt: new Date().toISOString(),
        termsAndPrivacyVersion: 'ZA-1.0',
        termsAndPrivacyCountryCode: 'ZA',
      });
    }

    let referral = null;
    if (requestedRole === 'driver' && inviteToken) {
      referral = await attachDriverToAgentInvite({
        driverUserId: req.userId,
        inviteToken,
      });
    } else if (requestedRole === 'passenger' && inviteToken) {
      referral = await attachPassengerToAgentInvite({
        passengerUserId: req.userId,
        inviteToken,
      });
    }

    let passengerPeerReferral = null;
    if (requestedRole === 'passenger' && referrerEmail) {
      try {
        const peerResult = await attachPassengerPeerReferral({
          referredUserId: req.userId,
          referrerEmail,
          source: 'signup_email',
        });
        passengerPeerReferral = peerResult.referral;
      } catch (peerError) {
        if (peerError.status === 400) {
          return res.status(400).json({ error: peerError.message || 'Invalid referral' });
        }
        throw peerError;
      }
    }

    if (referral) {
      console.log('[users.register] agent referral attached', {
        userId: req.userId,
        role: requestedRole,
        inviteToken,
        agentUserId: referral.agentUserId,
        inviteId: referral.inviteId,
        source: referral.source,
      });
      await mergePrivateMetadata(req.userId, {
        referredByAgentId: referral.agentUserId,
        recruitmentSource: referral.source,
      });
    }

    const user = await getUserById(req.userId);
    await upsertClerkUserToMysql(user);
    await saveRegistrationCity(req.userId, registrationCity);
    return res.status(201).json({
      ...toAppUser(user),
      registrationCity: registrationCity?.city || null,
      passengerPeerReferral,
    });
  } catch (err) {
    if (err.status === 400) {
      return res.status(400).json({ error: err.message || 'Invalid invite link' });
    }
    if (err.status === 409) {
      return res.status(409).json({
        error: err.message || 'Agent link period expired',
        code: err.code || 'AGENT_LINK_CONFLICT',
      });
    }
    console.error('POST /api/users/register', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/agent-referral/attach', requireAuth, async (req, res) => {
  try {
    const inviteToken = String(req.body?.inviteToken || '').trim();
    if (!inviteToken) {
      return res.status(400).json({ error: 'inviteToken is required' });
    }

    const user = await getUserById(req.userId);
    const appUser = toAppUser(user);
    await upsertClerkUserToMysql(user);
    let referral = null;
    if (appUser.role === 'driver') {
      referral = await attachDriverToAgentInvite({
        driverUserId: req.userId,
        inviteToken,
      });
    } else if (appUser.role === 'passenger') {
      referral = await attachPassengerToAgentInvite({
        passengerUserId: req.userId,
        inviteToken,
      });
    } else {
      return res.status(400).json({ error: 'Only driver or passenger accounts can be linked to an agent invite' });
    }

    if (referral) {
      console.log('[users.agent-referral.attach] agent referral attached', {
        userId: req.userId,
        role: appUser.role,
        inviteToken,
        agentUserId: referral.agentUserId,
        inviteId: referral.inviteId,
        source: referral.source,
      });
      await mergePrivateMetadata(req.userId, {
        referredByAgentId: referral.agentUserId,
        recruitmentSource: referral.source,
      });
    }

    return res.status(201).json({
      ok: true,
      role: appUser.role,
      referral,
    });
  } catch (err) {
    if (err.status === 400) {
      return res.status(400).json({ error: err.message || 'Invalid invite link' });
    }
    if (err.status === 409) {
      return res.status(409).json({
        error: err.message || 'Agent link period expired',
        code: err.code || 'AGENT_LINK_CONFLICT',
      });
    }
    console.error('POST /api/users/agent-referral/attach', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/me', requireAuth, async (req, res) => {
  try {
    const clerkClient = getUserStore();
    const currentUser = await getUserById(req.userId);
    const role = normalizeRole(currentUser.publicMetadata?.role);
    const firstName = req.body?.firstName === undefined ? currentUser.firstName : String(req.body.firstName || '').trim();
    const lastName = req.body?.lastName === undefined ? currentUser.lastName : String(req.body.lastName || '').trim();
    const phoneVisibleToDrivers = req.body?.phoneVisibleToDrivers;
    const profileImageUrl = req.body?.profileImageUrl;
    const acceptTermsAndPrivacy = req.body?.acceptTermsAndPrivacy === true;
    const requestedCountryCode = req.body?.registrationCountryCode === undefined
      ? null
      : String(req.body.registrationCountryCode || '').trim().toUpperCase();
    if (requestedCountryCode && !['ZA', 'ZW'].includes(requestedCountryCode)) {
      return res.status(400).json({ error: 'registrationCountryCode must be ZA or ZW' });
    }
    const nextProfileImageUrl = profileImageUrl === undefined
      ? undefined
      : (profileImageUrl ? String(profileImageUrl).trim() : null);

    await clerkClient.users.updateUser(req.userId, {
      firstName: firstName || null,
      lastName: lastName || null,
    });

    if (phoneVisibleToDrivers !== undefined || profileImageUrl !== undefined || acceptTermsAndPrivacy) {
      const nextPrivateMetadataPatch = {
        ...(phoneVisibleToDrivers !== undefined ? { phoneVisibleToDrivers: phoneVisibleToDrivers === true } : {}),
        ...(acceptTermsAndPrivacy ? {
          termsAndPrivacyAcceptedAt: new Date().toISOString(),
          termsAndPrivacyVersion: 'ZA-1.0',
          termsAndPrivacyCountryCode: requestedCountryCode || 'ZA',
        } : {}),
      };

      if (nextProfileImageUrl !== undefined) {
        if (role === 'driver') {
          nextPrivateMetadataPatch.pendingDriverProfileImageUrl = nextProfileImageUrl;
          nextPrivateMetadataPatch.driverProfileImageReviewStatus = nextProfileImageUrl ? 'pending' : null;
          nextPrivateMetadataPatch.driverProfileImageSubmittedAt = nextProfileImageUrl ? new Date().toISOString() : null;
          nextPrivateMetadataPatch.driverProfileImageReviewedAt = null;
          nextPrivateMetadataPatch.driverProfileImageRejectionReason = null;
        } else {
          nextPrivateMetadataPatch.profileImageUrl = nextProfileImageUrl;
        }
      }

      await mergePrivateMetadata(req.userId, nextPrivateMetadataPatch);
    }

    const nextUser = await getUserById(req.userId);
    await upsertClerkUserToMysql(nextUser);
    if (requestedCountryCode) {
      await saveRegistrationCity(req.userId, {
        city: null,
        countryCode: requestedCountryCode,
        latitude: null,
        longitude: null,
        source: 'manual_country_selection',
      });
    }
    return res.json({ ...toAppUser(nextUser), registrationCountryCode: requestedCountryCode || undefined });
  } catch (err) {
    console.error('PATCH /api/users/me', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/push-token', requireAuth, async (req, res) => {
  try {
    const pushToken = String(req.body?.pushToken || '').trim();
    if (!pushToken) {
      return res.status(400).json({ error: 'pushToken is required' });
    }

    const nextMeta = await mergePrivateMetadata(req.userId, {
      pushToken,
    });

    console.log('[users.push-token] saved', {
      userId: req.userId,
      hasToken: !!(nextMeta.pushToken || pushToken),
      tokenPreview: String(nextMeta.pushToken || pushToken).slice(0, 18),
    });

    return res.status(201).json({ pushToken: nextMeta.pushToken || pushToken });
  } catch (err) {
    console.error('POST /api/users/push-token', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/support/tawk/session', requireAuth, async (req, res) => {
  try {
    const config = getTawkConfig();
    if (!config.enabled) return res.json({ enabled: false });

    const user = await getUserById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const session = createTawkSessionToken({ userId: req.userId });
    const configuredOrigin = String(process.env.PUBLIC_API_BASE_URL || '').trim().replace(/\/$/, '');
    const forwardedProtocol = String(req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const requestOrigin = `${forwardedProtocol || req.protocol}://${req.get('host')}`;
    const origin = configuredOrigin || requestOrigin;

    return res.json({
      enabled: true,
      url: `${origin}/api/users/support/tawk/widget?session=${encodeURIComponent(session)}`,
    });
  } catch (err) {
    console.error('GET /api/users/support/tawk/session', err);
    return res.status(500).json({ error: 'Could not open support chat' });
  }
});

router.get('/support/tawk/widget', async (req, res) => {
  try {
    const session = verifyTawkSessionToken(req.query?.session);
    if (!session) return res.status(401).type('text/plain').send('This support session has expired. Please return to the app and try again.');

    const user = await getUserById(session.userId);
    if (!user) return res.status(404).type('text/plain').send('This support account could not be found.');
    const appUser = toAppUser(user);
    const html = buildTawkWidgetHtml({
      userId: session.userId,
      role: appUser.role,
      name: [appUser.first_name, appUser.last_name].filter(Boolean).join(' ').trim(),
      email: appUser.email,
      phone: appUser.phone_number,
    });
    if (!html) return res.status(503).type('text/plain').send('Support chat is not configured.');
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('Referrer-Policy', 'no-referrer');
    return res.status(200).type('html').send(html);
  } catch (err) {
    console.error('GET /api/users/support/tawk/widget', err);
    return res.status(500).type('text/plain').send('Support chat could not be opened.');
  }
});

router.post('/support/tawk/webhook', async (req, res) => {
  try {
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    if (!verifyTawkWebhookSignature(rawBody, req.get('x-tawk-signature'))) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const details = getTawkWebhookEventDetails(req.body || {}, rawBody);
    await query(
      `INSERT IGNORE INTO tawk_support_events
        (event_key, event_type, chat_id, user_id, payload_json)
       VALUES (?, ?, ?, ?, ?)`,
      [details.eventKey, details.eventType, details.chatId, details.userId, rawBody.toString('utf8')]
    );
    return res.status(202).json({ ok: true });
  } catch (err) {
    console.error('POST /api/users/support/tawk/webhook', err);
    return res.status(500).json({ error: 'Could not process support webhook' });
  }
});

router.get('/support/thread', requireAuth, async (req, res) => {
  try {
    await autoCloseInactiveSupportThreads();
    const user = await getUserById(req.userId);
    const appUser = toAppUser(user);
    await upsertClerkUserToMysql(user);
    const thread = await getSupportThreadForUser(req.userId, appUser.role);
    return res.json({ thread: shapeSupportThread(thread) });
  } catch (err) {
    console.error('GET /api/users/support/thread', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/support/messages', requireAuth, async (req, res) => {
  try {
    await autoCloseInactiveSupportThreads();
    const user = await getUserById(req.userId);
    const appUser = toAppUser(user);
    await upsertClerkUserToMysql(user);
    // Do not create a thread on open — only after the user actually sends a message.
    const thread = await getSupportThreadForUser(req.userId, appUser.role);
    const messages = thread ? await listSupportMessages(thread.id) : [];
    return res.json({
      thread: shapeSupportThread(thread),
      messages: messages.map(shapeSupportMessage),
    });
  } catch (err) {
    console.error('GET /api/users/support/messages', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/support/messages', requireAuth, async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();
    const attachmentUrl = String(req.body?.attachmentUrl || req.body?.attachment_url || '').trim();
    if (!message && !attachmentUrl) {
      return res.status(400).json({ error: 'message or photo is required' });
    }

    const user = await getUserById(req.userId);
    const appUser = toAppUser(user);
    await upsertClerkUserToMysql(user);
    const thread = await getOrCreateSupportThreadForUser(req.userId, appUser.role);
    const created = await createSupportMessage({
      threadId: thread.id,
      senderType: appUser.role === 'driver' ? 'driver' : 'passenger',
      senderUserId: req.userId,
      message,
      attachmentUrl,
    });
    const currentThread = await getSupportThreadById(thread.id) || thread;
    const handoffRequested = requestsHumanSupport(message);
    const humanAssigned = Number(currentThread.assigned_admin_id || 0) > 0;

    let aiReplyRecord = null;
    // Skip AI auto-reply for photo/verification submissions — agents should handle recovery docs.
    // Once a human is assigned, or the user asks for one, the AI must leave the conversation.
    if (message && !attachmentUrl && !handoffRequested && !humanAssigned) {
      try {
        const supportAgentSettings = await getSupportAgentSettings();
        if (supportAgentSettings.enabled) {
          const allMessages = await listSupportMessages(thread.id);
          const aiReply = await generateSupportAgentReply({
            thread: currentThread,
            messages: allMessages,
            incomingMessage: message,
          });

          const createdAiReply = await createSupportMessage({
            threadId: thread.id,
            senderType: 'admin',
            isAiReply: true,
            aiProvider: aiReply.provider,
            aiModel: aiReply.model,
            message: String(aiReply?.message || '').trim(),
          });

          aiReplyRecord = shapeSupportMessage(createdAiReply);
          emitSupportChatMessageToUser(req.userId, {
            threadId: thread.id,
            messageRecord: aiReplyRecord,
          });

          const pushToken = String(user?.privateMetadata?.pushToken || '').trim();
          if (pushToken) {
            await sendExpoPushNotifications({
              to: pushToken,
              title: 'Support assistant replied',
              body: aiReply.message.length > 100 ? `${aiReply.message.slice(0, 97)}...` : aiReply.message,
              data: {
                type: 'support_chat',
                threadId: thread.id,
              },
            });
          }
        }
      } catch (agentError) {
        console.error('Support agent auto-reply failed', agentError);
      }
    }

    return res.status(201).json({
      thread: shapeSupportThread(currentThread),
      messageRecord: shapeSupportMessage(created),
      aiReplyRecord,
      handoffRequested,
    });
  } catch (err) {
    console.error('POST /api/users/support/messages', err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Server error' });
  }
});

router.post('/support/rating', requireAuth, async (req, res) => {
  try {
    const rating = Number(req.body?.rating);
    const feedback = String(req.body?.feedback || '').trim().slice(0, 1000) || null;
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'rating must be between 1 and 5' });
    }
    const user = await getUserById(req.userId);
    const appUser = toAppUser(user);
    const thread = await getSupportThreadForUser(req.userId, appUser.role);
    if (!thread || !thread.assigned_admin_id) {
      return res.status(409).json({ error: 'No support agent is assigned to this conversation' });
    }
    if (String(thread.status || '') !== 'closed') {
      return res.status(409).json({ error: 'You can rate the support agent after the conversation is closed' });
    }
    await query(
      `INSERT INTO support_agent_ratings (
         thread_id, admin_user_id, user_id, user_role, rating, feedback
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         admin_user_id = VALUES(admin_user_id),
         rating = VALUES(rating),
         feedback = VALUES(feedback),
         updated_at = CURRENT_TIMESTAMP`,
      [thread.id, thread.assigned_admin_id, req.userId, appUser.role === 'driver' ? 'driver' : 'passenger', rating, feedback]
    );
    return res.json({
      rating: {
        rating,
        feedback,
        ratedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('POST /api/users/support/rating', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/me', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.userId, { skipCache: true });
    const appUser = toAppUser(user);
    await upsertClerkUserToMysql(user);
    await deleteEndUserAccount(req.userId, appUser.role, {
      email: appUser.email || null,
      fullName: [appUser.first_name, appUser.last_name].filter(Boolean).join(' ').trim() || null,
    });
    return res.json({ ok: true, role: appUser.role });
  } catch (err) {
    const status = Number(err?.status) || 500;
    console.error('DELETE /api/users/me', err);
    return res.status(status).json({
      error: err?.message || 'Server error',
      code: err?.code || undefined,
      availableBalance: err?.availableBalance,
    });
  }
});

export default router;
