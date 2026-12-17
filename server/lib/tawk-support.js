import crypto from 'crypto';

const SESSION_TTL_SECONDS = 10 * 60;

function envValue(name) {
  return String(process.env[name] || '').trim();
}

function isEnabledValue(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function encodeJson(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signValue(value, secret) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function safeCompare(left, right) {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function jsonForHtml(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function getTawkConfig() {
  const propertyId = envValue('TAWK_PROPERTY_ID');
  const widgetId = envValue('TAWK_WIDGET_ID') || 'default';
  const apiKey = envValue('TAWK_API_KEY');
  const sessionSecret = envValue('TAWK_SESSION_SECRET');
  const webhookSecret = envValue('TAWK_WEBHOOK_SECRET');
  const enabled = isEnabledValue(process.env.TAWK_ENABLED)
    && Boolean(propertyId && widgetId && apiKey && sessionSecret);

  return { enabled, propertyId, widgetId, apiKey, sessionSecret, webhookSecret };
}

export function createTawkSessionToken(profile) {
  const config = getTawkConfig();
  if (!config.enabled) return null;

  const now = Math.floor(Date.now() / 1000);
  const payload = encodeJson({
    userId: String(profile.userId || '').trim(),
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
  });
  return `${payload}.${signValue(payload, config.sessionSecret)}`;
}

export function verifyTawkSessionToken(token) {
  const config = getTawkConfig();
  const [payload, signature, ...extra] = String(token || '').split('.');
  if (!config.enabled || !payload || !signature || extra.length > 0) return null;
  if (!safeCompare(signature, signValue(payload, config.sessionSecret))) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!decoded.userId || !Number.isFinite(Number(decoded.exp)) || Number(decoded.exp) < now) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function buildTawkWidgetHtml(profile) {
  const config = getTawkConfig();
  if (!config.enabled) return null;

  const visitor = {
    userId: String(profile.userId || '').trim(),
    name: String(profile.name || '').trim() || 'Trust Express user',
    email: String(profile.email || '').trim() || undefined,
    phone: String(profile.phone || '').trim() || undefined,
    role: String(profile.role || 'passenger').trim(),
  };
  const loginHash = crypto.createHmac('sha256', config.apiKey).update(visitor.userId).digest('hex');
  const widgetUrl = `https://embed.tawk.to/${encodeURIComponent(config.propertyId)}/${encodeURIComponent(config.widgetId)}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
  <meta name="color-scheme" content="light" />
  <title>Trust Express Support</title>
  <style>html,body{height:100%;margin:0;background:#fff;font-family:Arial,sans-serif}#loading{display:flex;height:100%;align-items:center;justify-content:center;color:#64748b;font-size:15px}</style>
</head>
<body>
  <div id="loading">Opening support chat…</div>
  <script>
    window.Tawk_API = window.Tawk_API || {};
    window.Tawk_LoadStart = new Date();
    window.Tawk_API.onLoad = function () {
      var visitor = ${jsonForHtml(visitor)};
      var login = { userId: visitor.userId, hash: ${jsonForHtml(loginHash)}, name: visitor.name };
      if (visitor.email) login.email = visitor.email;
      if (visitor.phone) login.phone = visitor.phone;
      window.Tawk_API.login(login, function (error) {
        if (!error) {
          window.Tawk_API.setAttributes({ role: visitor.role }, function () {});
        }
        window.Tawk_API.maximize();
        var loading = document.getElementById('loading');
        if (loading) loading.remove();
      });
    };
    (function () {
      var script = document.createElement('script');
      script.async = true;
      script.src = ${jsonForHtml(widgetUrl)};
      script.charset = 'UTF-8';
      script.setAttribute('crossorigin', '*');
      document.head.appendChild(script);
    })();
  </script>
</body>
</html>`;
}

export function verifyTawkWebhookSignature(rawBody, providedSignature) {
  const secret = getTawkConfig().webhookSecret;
  if (!secret || !rawBody || !providedSignature) return false;

  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const signature = String(providedSignature).trim().replace(/^sha1=/i, '');
  const hex = crypto.createHmac('sha1', secret).update(body).digest('hex');
  const base64 = crypto.createHmac('sha1', secret).update(body).digest('base64');
  return safeCompare(signature, hex) || safeCompare(signature, base64);
}

export function getTawkWebhookEventDetails(payload, rawBody) {
  const eventType = String(payload?.event || payload?.type || payload?.eventType || 'unknown').slice(0, 80);
  const providerEventId = String(payload?.eventId || payload?.id || '').trim();
  const chatId = String(payload?.chatId || payload?.chat?.id || payload?.ticket?.id || '').trim();
  const userId = String(
    payload?.userId
      || payload?.visitor?.userId
      || payload?.chat?.visitor?.userId
      || payload?.chat?.visitor?.attributes?.userId
      || ''
  ).trim();
  const eventKey = providerEventId || crypto.createHash('sha256').update(rawBody).digest('hex');

  return {
    eventKey: eventKey.slice(0, 128),
    eventType,
    chatId: chatId.slice(0, 128) || null,
    userId: userId.slice(0, 191) || null,
  };
}
