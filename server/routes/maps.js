import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { query as dbQuery } from '../db/connection.js';
import { fetchCachedDirections } from '../lib/maps-directions.js';
import {
  fetchCachedPlaceAutocomplete,
  fetchCachedPlaceDetails,
} from '../lib/maps-places.js';

const router = Router();

async function getUserCountryCode(userId) {
  const [market] = await dbQuery(
    'SELECT registration_country_code FROM users WHERE clerk_user_id = ? LIMIT 1',
    [userId]
  );
  return String(market?.registration_country_code || '').toUpperCase() === 'ZA' ? 'ZA' : 'ZW';
}

// Track API calls for the configured maps providers.
const apiCallStats = {
  directions: { count: 0, cacheHits: 0, errors: 0 },
  placesAutocomplete: { count: 0, cacheHits: 0, errors: 0 },
  placesDetails: { count: 0, cacheHits: 0, errors: 0 },
  lastUpdated: new Date().toISOString(),
};

// Debug endpoint to check stats
router.get('/stats', (req, res) => {
  return res.json({
    ...apiCallStats,
    uptime: Date.now(),
  });
});

router.post('/directions', requireAuth, async (req, res) => {
  try {
    apiCallStats.directions.count++;
    
    const {
      origin,
      destination,
      waypoints,
      includeTraffic = false,
      cachePrecision,
      cacheTtlSeconds,
    } = req.body || {};

    const route = await fetchCachedDirections({
      origin,
      destination,
      waypoints,
      includeTraffic: includeTraffic === true,
      cachePrecision,
      cacheTtlSeconds,
    });

    if (route.cacheHit) {
      apiCallStats.directions.cacheHits++;
    }

    return res.json({
      route: {
        polyline: route.polyline || '',
        coordinates: Array.isArray(route.coordinates) ? route.coordinates : [],
        distanceMeters: route.distanceMeters || 0,
        durationSeconds: route.durationSeconds || 0,
        distanceKm: route.distanceKm,
        durationMinutes: route.durationMinutes,
        nextInstruction: route.nextInstruction || '',
        includeTraffic: Boolean(route.includeTraffic),
        fallback: Boolean(route.fallback),
      },
      cacheHit: Boolean(route.cacheHit),
    });
  } catch (error) {
    apiCallStats.directions.errors++;
    const status = Number(error?.status || 500);
    if (status >= 500) {
      console.error('POST /api/maps/directions', error);
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      error: error?.message || 'Could not load directions',
    });
  }
});

router.post('/places/autocomplete', requireAuth, async (req, res) => {
  try {
    apiCallStats.placesAutocomplete.count++;
    
    const {
      query,
      originCoordinate,
      sessionToken,
      cacheTtlSeconds,
    } = req.body || {};
    const countryCode = await getUserCountryCode(req.userId);

    const result = await fetchCachedPlaceAutocomplete({
      query,
      originCoordinate,
      sessionToken,
      cacheTtlSeconds,
      countryCode,
    });

    if (result.cacheHit) {
      apiCallStats.placesAutocomplete.cacheHits++;
    }

    return res.json({
      suggestions: Array.isArray(result.suggestions) ? result.suggestions : [],
      cacheHit: Boolean(result.cacheHit),
    });
  } catch (error) {
    apiCallStats.placesAutocomplete.errors++;
    const status = Number(error?.status || 500);
    if (status >= 500) {
      console.error('POST /api/maps/places/autocomplete', error);
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      error: error?.message || 'Could not load place suggestions',
    });
  }
});

router.post('/places/details', requireAuth, async (req, res) => {
  try {
    apiCallStats.placesDetails.count++;
    
    const {
      placeId,
      sessionToken,
      cacheTtlSeconds,
    } = req.body || {};
    const countryCode = await getUserCountryCode(req.userId);

    const result = await fetchCachedPlaceDetails({
      placeId,
      sessionToken,
      cacheTtlSeconds,
      countryCode,
    });

    if (result.cacheHit) {
      apiCallStats.placesDetails.cacheHits++;
    }

    return res.json({
      place: result.place || null,
      cacheHit: Boolean(result.cacheHit),
    });
  } catch (error) {
    apiCallStats.placesDetails.errors++;
    const status = Number(error?.status || 500);
    if (status >= 500) {
      console.error('POST /api/maps/places/details', error);
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      error: error?.message || 'Could not load place details',
    });
  }
});

export default router;
