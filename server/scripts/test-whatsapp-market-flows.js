import 'dotenv/config';
import assert from 'node:assert/strict';

process.env.WHATSAPP_ACCESS_TOKEN = '';
process.env.WHATSAPP_PHONE_NUMBER_ID = '';

const { handleWhatsAppRideMessage } = await import('../lib/whatsapp/ride-booking.js');
const { loadSession } = await import('../lib/whatsapp/session-store.js');
const { query } = await import('../db/connection.js');

const flows = [
  {
    phone: '263779999991',
    localPhone: '0779999991',
    countryCode: 'ZW',
    currencyCode: 'USD',
    city: 'Bulawayo',
    pickup: { latitude: -20.1535, longitude: 28.587, name: 'ZW test pickup' },
    dropoff: { latitude: -20.165, longitude: 28.605, name: 'ZW test dropoff' },
    paymentAction: 'pay_cash',
  },
  {
    phone: '27719999991',
    localPhone: '0719999991',
    countryCode: 'ZA',
    currencyCode: 'ZAR',
    city: 'Johannesburg',
    pickup: { latitude: -26.2041, longitude: 28.0473, name: 'ZA test pickup' },
    dropoff: { latitude: -26.1905, longitude: 28.056, name: 'ZA test dropoff' },
    paymentAction: 'pay_online',
  },
];

const userIds = flows.map((flow) => `whatsapp:${flow.phone}`);
const text = (body) => ({ type: 'text', text: { body } });
const button = (id, title = id) => ({
  type: 'interactive',
  interactive: { type: 'button_reply', button_reply: { id, title } },
});
const list = (id, title = id) => ({
  type: 'interactive',
  interactive: { type: 'list_reply', list_reply: { id, title } },
});
const location = (value) => ({ type: 'location', location: value });

const existing = await query(
  `SELECT clerk_user_id FROM users WHERE clerk_user_id IN (${userIds.map(() => '?').join(',')})`,
  userIds
);
assert.equal(existing.length, 0, 'WhatsApp market test users already exist; refusing to overwrite them');

const results = [];
try {
  for (const flow of flows) {
    await handleWhatsAppRideMessage(flow.phone, text('menu'));
    await handleWhatsAppRideMessage(flow.phone, text('Test Passenger'));
    await handleWhatsAppRideMessage(flow.phone, text(flow.city));
    await handleWhatsAppRideMessage(flow.phone, button('reg_terms_accept', 'Accept'));
    await handleWhatsAppRideMessage(flow.phone, button('book_ride', 'Book a Ride'));
    await handleWhatsAppRideMessage(flow.phone, list('tier:trust-express', 'Trust Express'));
    await handleWhatsAppRideMessage(flow.phone, location(flow.pickup));
    await handleWhatsAppRideMessage(flow.phone, location(flow.dropoff));
    await handleWhatsAppRideMessage(flow.phone, list('pax_1', '1 passenger'));
    await handleWhatsAppRideMessage(flow.phone, button(flow.paymentAction));

    const session = await loadSession(flow.phone);
    const [user] = await query(
      `SELECT clerk_user_id, phone_number, registration_country_code
       FROM users WHERE clerk_user_id = ? LIMIT 1`,
      [`whatsapp:${flow.phone}`]
    );
    assert.equal(session.state, 'awaiting_confirmation');
    assert.equal(session.payload.countryCode, flow.countryCode);
    assert.equal(session.payload.currencyCode, flow.currencyCode);
    assert.equal(session.payload.quote.countryCode, flow.countryCode);
    assert.equal(session.payload.quote.currencyCode, flow.currencyCode);
    assert.ok(Number(session.payload.quote.distanceKm) > 0);
    assert.ok(Number(session.payload.quote.estimatedAmount) > 0);
    assert.equal(user.registration_country_code, flow.countryCode);
    assert.equal(user.phone_number, flow.localPhone);
    results.push({
      countryCode: flow.countryCode,
      state: session.state,
      currencyCode: session.payload.quote.currencyCode,
      amount: session.payload.quote.estimatedAmount,
      distanceKm: session.payload.quote.distanceKm,
      paymentMethod: session.payload.quote.paymentMethod,
    });
  }
  console.log(JSON.stringify({ passed: true, flows: results }, null, 2));
} finally {
  await query(
    `DELETE FROM whatsapp_sessions WHERE whatsapp_phone IN (${flows.map(() => '?').join(',')})`,
    flows.map((flow) => flow.phone)
  );
  await query(
    `DELETE FROM users WHERE clerk_user_id IN (${userIds.map(() => '?').join(',')})`,
    userIds
  );
  const remainingUsers = await query(
    `SELECT clerk_user_id FROM users WHERE clerk_user_id IN (${userIds.map(() => '?').join(',')})`,
    userIds
  );
  const remainingSessions = await query(
    `SELECT whatsapp_phone FROM whatsapp_sessions WHERE whatsapp_phone IN (${flows.map(() => '?').join(',')})`,
    flows.map((flow) => flow.phone)
  );
  assert.equal(remainingUsers.length, 0);
  assert.equal(remainingSessions.length, 0);
}

process.exit(0);
