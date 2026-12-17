# Tawk.to support setup

The mobile apps open Tawk.to inside a native WebView. If Tawk is disabled or incomplete, the existing Trust Express support chat remains available automatically.

## Tawk dashboard

1. Create or select the Trust Express property in Tawk.to.
2. Copy the property ID and widget ID from the widget embed code.
3. Enable Secure Mode and copy the site API key.
4. Add a webhook pointing to:

   `https://ridehailcarsserver.online/api/users/support/tawk/webhook`

5. Use a strong webhook secret and enter the same value on the server.

## Server environment

```env
TAWK_ENABLED=true
TAWK_PROPERTY_ID=your_property_id
TAWK_WIDGET_ID=default
TAWK_API_KEY=your_secure_mode_site_api_key
TAWK_SESSION_SECRET=a_long_random_server_secret
TAWK_WEBHOOK_SECRET=the_secret_configured_in_tawk
```

Never expose `TAWK_API_KEY`, `TAWK_SESSION_SECRET`, or `TAWK_WEBHOOK_SECRET` in Expo environment variables or client code.

## Database

Run the event archive migration from the `server` directory:

```bash
npm run db:migrate:tawk-support
```

## Mobile build

The integration adds `react-native-webview`, so install a new native Android/iOS build before testing it on a device.
