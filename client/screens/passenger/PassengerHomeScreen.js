import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  ScrollView,
  TextInput,
  Modal,
  KeyboardAvoidingView,
  Platform,
  Image,
  BackHandler,
  AppState,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { useBottomTabBarHeight } from '@react-navigation/bottom-tabs';
import { useIsFocused } from '@react-navigation/native';
import { useAuth, useUser } from '../../auth/AuthProvider';
import MapView, { Marker, Polyline } from '../../components/maps/MapViewCompat';
import { LetterMarker, PIN_COLORS, stopLetter } from '../../components/maps/LetterPin';
import * as Location from 'expo-location';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { PRIMARY_BLUE } from '../../constants/colors';
import { formatMarketCurrency, getMarket } from '../../constants/market';
import {
  BULAWAYO_GEO_LOCK_ENABLED,
  BULAWAYO_DEFAULT_REGION,
  BULAWAYO_SERVICE_BOUNDS_ARRAY,
  BULAWAYO_CENTER_COORDINATE,
  SERVICE_AREA_LABEL,
  filterBulawayoSuggestions,
  isCoordinateInBulawayoServiceArea,
} from '../../constants/serviceArea';
import {
  getDirectionsRoute,
  getNearbyPassengerDrivers,
  getPassengerCurrentRide,
  getPassengerRideHistory,
  getPlaceAutocomplete,
  getPlaceDetails,
} from '../../api';
import { connectRealtime } from '../../realtime';
import RideTierCarIcon from '../../components/RideTierCarIcon';
import {
  PASSENGER_RIDE_MAP_BOOKING_MAX_DELTA,
  PASSENGER_RIDE_MAP_MIN_DELTA,
  buildPassengerRideMapRegion,
} from '../../lib/passengerRideMap';

const HARARE_FALLBACK = BULAWAYO_DEFAULT_REGION;
const SERVICE_AREA_TITLE = 'Outside service area';

function toRadians(value) {
  return (value * Math.PI) / 180;
}

function calculateDistanceKm(start, end) {
  if (!start || !end) return 0;
  const earthRadiusKm = 6371;
  const dLat = toRadians(end.latitude - start.latitude);
  const dLng = toRadians(end.longitude - start.longitude);
  const lat1 = toRadians(start.latitude);
  const lat2 = toRadians(end.latitude);
  const a = (
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2)
  );
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

function generatePlacesSessionToken() {
  return `trustcars-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const PLACE_SEARCH_MIN_CHARS = 3;
const PLACE_SEARCH_DEBOUNCE_MS = 700;
const PLACE_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const PLACE_DETAILS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PLACE_CACHE_ENTRIES = 80;
const MAX_INTERMEDIATE_STOPS = 2;
const LOCATION_REFRESH_MIN_INTERVAL_MS = 20 * 1000;
const LOCATION_REFRESH_MIN_MOVE_METERS = 40;
const ROUTE_REQUEST_TIMEOUT_MS = 10 * 1000;

function normalizeSearchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchRideRoute(token, origin, destination, waypoints = []) {
  if (!token || !origin || !destination) {
    return { coordinates: null, distanceKm: null, durationMinutes: null };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ROUTE_REQUEST_TIMEOUT_MS);
  let data;
  try {
    data = await getDirectionsRoute(token, {
      origin,
      destination,
      waypoints,
      cacheTtlSeconds: 1800,
    }, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
  const route = data?.route || {};

  return {
    coordinates: Array.isArray(route.coordinates) && route.coordinates.length > 1 ? route.coordinates : null,
    distanceKm: Number(route.distanceKm || 0) > 0 ? Number(route.distanceKm) : null,
    durationMinutes: Number(route.durationMinutes || 0) > 0 ? Number(route.durationMinutes) : null,
    fallback: Boolean(route.fallback),
  };
}

function buildEstimatedRideRoute(origin, destination, waypoints = []) {
  const coordinates = [origin, ...waypoints, destination]
    .map(normalizeRouteCoordinate)
    .filter(Boolean);
  let distanceKm = 0;
  for (let index = 1; index < coordinates.length; index += 1) {
    distanceKm += calculateDistanceKm(coordinates[index - 1], coordinates[index]);
  }
  if (!(distanceKm > 0) || coordinates.length < 2) {
    return { coordinates: [], distanceKm: null, durationMinutes: null, fallback: true };
  }
  return {
    coordinates,
    distanceKm,
    durationMinutes: Math.max(1, Math.round(distanceKm * 4)),
    fallback: true,
  };
}

function normalizeRouteCoordinate(value) {
  const latitude = Number(value?.latitude ?? value?.lat);
  const longitude = Number(value?.longitude ?? value?.lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude, longitude };
}

function normalizeRouteCoordinates(values) {
  if (!Array.isArray(values)) return [];
  return values.map(normalizeRouteCoordinate).filter(Boolean);
}

function buildRouteRegion(start, end, extraCoordinates = []) {
  return buildPassengerRideMapRegion(
    [start, end, ...extraCoordinates],
    {
      minDelta: PASSENGER_RIDE_MAP_MIN_DELTA,
      maxDelta: PASSENGER_RIDE_MAP_BOOKING_MAX_DELTA,
      fallback: HARARE_FALLBACK,
    }
  );
}

function formatCoordinateLabel(prefix, coordinate) {
  if (!coordinate) return prefix;
  return `${prefix} (${coordinate.latitude.toFixed(4)}, ${coordinate.longitude.toFixed(4)})`;
}

function areCoordinatesClose(left, right) {
  if (!left || !right) return false;
  return (
    Math.abs(Number(left.latitude) - Number(right.latitude)) < 0.0002 &&
    Math.abs(Number(left.longitude) - Number(right.longitude)) < 0.0002
  );
}

function placeCoordinateKey(coordinate) {
  if (!coordinate) return 'none';
  return `${Number(coordinate.latitude).toFixed(3)},${Number(coordinate.longitude).toFixed(3)}`;
}

function placeSearchCacheKey({ field, query, originCoordinate }) {
  return [
    String(field || 'destination'),
    normalizeSearchText(query),
    placeCoordinateKey(originCoordinate),
  ].join('|');
}

function getFreshCacheValue(cache, key, ttlMs) {
  const cached = cache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.createdAt > ttlMs) {
    cache.delete(key);
    return null;
  }
  return cached.value;
}

function setBoundedCacheValue(cache, key, value) {
  cache.set(key, { createdAt: Date.now(), value });
  while (cache.size > MAX_PLACE_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

function stripRoutePrefix(label) {
  return String(label || '')
    .replace(/^Pickup:\s*/i, '')
    .replace(/^Drop-?off:\s*/i, '')
    .trim();
}

function toRideCoordinate(ride) {
  const nested = ride?.dropoffCoordinate;
  if (nested && Number.isFinite(Number(nested.latitude)) && Number.isFinite(Number(nested.longitude))) {
    return {
      latitude: Number(nested.latitude),
      longitude: Number(nested.longitude),
    };
  }

  const latitude = Number(
    ride?.dropoff_lat ??
    ride?.dropoffLatitude ??
    ride?.dropoff_latitude ??
    ride?.dropoffLat
  );
  const longitude = Number(
    ride?.dropoff_lng ??
    ride?.dropoffLongitude ??
    ride?.dropoff_longitude ??
    ride?.dropoffLng
  );

  if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
    return { latitude, longitude };
  }
  return null;
}

function looksLikePlusCode(value) {
  const text = String(value || '').trim();
  // Basic Plus Code pattern like "428R+4V9" or "GF7V+23"
  if (!text || !text.includes('+')) return false;
  return /^[0-9A-Z]{4,}\+[0-9A-Z]{2,}$/i.test(text.replace(/\s+/g, ''));
}

async function getReadableLocationLabel(prefix, coordinate) {
  try {
    const places = await Location.reverseGeocodeAsync(coordinate);
    const place = places?.[0];
    if (!place) return formatCoordinateLabel(prefix, coordinate);

    const safeName = looksLikePlusCode(place.name) ? null : place.name;
    const parts = [safeName, place.street, place.district, place.city].filter(Boolean);
    return parts.length ? `${prefix}: ${parts.slice(0, 2).join(', ')}` : formatCoordinateLabel(prefix, coordinate);
  } catch (error) {
    return formatCoordinateLabel(prefix, coordinate);
  }
}

async function hydrateSuggestionDistances(items, originCoordinate) {
  if (!Array.isArray(items) || items.length === 0) {
    return items || [];
  }

  const hydrated = await Promise.all(
    items.map(async (item) => {
      if (item.coordinate) {
        return item;
      }
      return {
        ...item,
        distanceKm: originCoordinate ? calculateDistanceKm(originCoordinate, item.coordinate) : 0,
      };
    })
  );

  return hydrated.sort((a, b) => (a.distanceKm || Number.MAX_SAFE_INTEGER) - (b.distanceKm || Number.MAX_SAFE_INTEGER));
}

async function searchZimbabweFirst(token, query, originCoordinate, sessionToken) {
  const normalized = query.trim();
  if (!normalized) return [];
  if (!token) return [];

  try {
    const data = await getPlaceAutocomplete(token, {
      query: normalized,
      originCoordinate,
      sessionToken,
      cacheTtlSeconds: PLACE_SEARCH_CACHE_TTL_MS / 1000,
    });
    return filterBulawayoSuggestions(Array.isArray(data?.suggestions) ? data.suggestions : []);
  } catch {
    return [];
  }
}

const HOME_CARD_BORDER = {
  borderWidth: 1,
  borderColor: '#e5e7eb',
};

const HOME_SHEET_BORDER = {
  borderTopWidth: 1,
  borderColor: '#e5e7eb',
};

export default function PassengerHomeScreen({ navigation, route }) {
  const insets = useSafeAreaInsets();
  const tabBarHeight = useBottomTabBarHeight();
  const isFocused = useIsFocused();
  const { getToken } = useAuth();
  const mapRef = useRef(null);
  const searchTimeoutRef = useRef(null);
  const placesSessionTokenRef = useRef(generatePlacesSessionToken());
  const resumeCheckInFlightRef = useRef(false);
  const getTokenRef = useRef(getToken);
  const placeSearchCacheRef = useRef(new Map());
  const placeDetailsCacheRef = useRef(new Map());
  const realtimeResumeInFlightRef = useRef(false);

  const [mapRegion, setMapRegion] = useState(HARARE_FALLBACK);
  const [currentLocationCoordinate, setCurrentLocationCoordinate] = useState(null);
  const [pickupCoordinate, setPickupCoordinate] = useState(null);
  const [dropoffCoordinate, setDropoffCoordinate] = useState(null);
  const [pickupLabel, setPickupLabel] = useState('Getting your location...');
  const [dropoffLabel, setDropoffLabel] = useState('Choose destination');
  const [intermediateStops, setIntermediateStops] = useState([]);
  const [pickupQuery, setPickupQuery] = useState('');
  const [destinationQuery, setDestinationQuery] = useState('');
  const [activeField, setActiveField] = useState('destination');
  const [showRouteModal, setShowRouteModal] = useState(false);
  const [loadingLocation, setLoadingLocation] = useState(true);
  const [locationError, setLocationError] = useState('');
  const [isCalculating, setIsCalculating] = useState(false);
  const [isSearchingSuggestions, setIsSearchingSuggestions] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const [routeCoordinates, setRouteCoordinates] = useState([]);
  const [routeDistanceKm, setRouteDistanceKm] = useState(null);
  const [routeDurationMinutes, setRouteDurationMinutes] = useState(null);
  const [routeReady, setRouteReady] = useState(false);
  const [routeIsEstimated, setRouteIsEstimated] = useState(false);
  const [nearbyDrivers, setNearbyDrivers] = useState([]);
  const [recentTrips, setRecentTrips] = useState([]);
  const [tripMode, setTripMode] = useState('ride'); // 'ride' | 'hire'
  const [homeView, setHomeView] = useState('landing'); // 'landing' | 'map'
  const { user } = useUser();

  useEffect(() => {
    navigation.setParams({ bookingMap: homeView === 'map' });
  }, [homeView, navigation]);

  useEffect(() => {
    if (homeView !== 'map' || !isFocused) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setHomeView('landing');
      return true;
    });
    return () => subscription.remove();
  }, [homeView, isFocused]);

  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  const getAuthToken = useCallback(async () => {
    const getTokenFn = getTokenRef.current;
    if (!getTokenFn) return null;
    return (await getTokenFn({ skipCache: true })) || (await getTokenFn());
  }, []);

  useEffect(() => {
    if (!isFocused) return undefined;
    let active = true;

    const resumeActiveRide = async () => {
      if (resumeCheckInFlightRef.current) return;
      resumeCheckInFlightRef.current = true;
      try {
        const token = await getAuthToken();
        if (!token || !active) return;
        const data = await getPassengerCurrentRide(token);
        const ride = data?.rideRequest;
        if (!active || !ride?.id) return;

        const rideStatus = String(ride?.status || '').toLowerCase();
        if (rideStatus === 'requested' || rideStatus === 'driver_found') {
          navigation.replace('PassengerNearbyCars', {
            pickupCoordinate: ride.pickupCoordinate,
            dropoffCoordinate: ride.dropoffCoordinate,
            pickupLabel: ride.pickupLabel,
            dropoffLabel: ride.dropoffLabel,
            distanceKm: Number(ride?.estimatedDistanceKm || 0),
            estimatedMinutes: Number(ride?.estimatedMinutes || 0),
            estimatedAmount: Number(ride?.estimatedAmount || 0),
            selectedTier: ride.requestedTierKey || ride.requestedTierName
              ? {
                  tierKey: ride.requestedTierKey || '',
                  tierName: ride.requestedTierName || 'Ride',
                }
              : null,
            rideRequest: {
              ...ride,
              remainingSecondsCapturedAt: Date.now(),
            },
            nearbyDrivers: Array.isArray(data?.acceptedDrivers) ? data.acceptedDrivers : [],
          });
          return;
        }

        navigation.replace('PassengerRideTracking', {
          pickupCoordinate: ride.pickupCoordinate,
          dropoffCoordinate: ride.dropoffCoordinate,
          pickupLabel: ride.pickupLabel,
          dropoffLabel: ride.dropoffLabel,
          estimatedAmount: Number(ride.estimatedAmount || 0),
          selectedTier: ride.requestedTierKey || ride.requestedTierName
            ? {
                tierKey: ride.requestedTierKey || '',
                tierName: ride.requestedTierName || 'Ride',
              }
            : null,
          driver: data?.assignedDriver || null,
          rideRequestId: ride.id,
        });
      } catch {
        // Stay on booking home if no active ride exists.
      } finally {
        resumeCheckInFlightRef.current = false;
      }
    };

    resumeActiveRide();
    const interval = setInterval(resumeActiveRide, 15000);

    return () => {
      active = false;
      clearInterval(interval);
      resumeCheckInFlightRef.current = false;
    };
  }, [isFocused, navigation]);

  useEffect(() => {
    if (!isFocused) return undefined;
    let active = true;
    let localSocket = null;

    const refreshCurrentRideFromRealtime = async () => {
      if (realtimeResumeInFlightRef.current) return;
      realtimeResumeInFlightRef.current = true;
      try {
        const token = await getAuthToken();
        if (!token || !active) return;
        const data = await getPassengerCurrentRide(token);
        const ride = data?.rideRequest;
        if (!active || !ride?.id) return;

        const rideStatus = String(ride?.status || '').toLowerCase();
        if (rideStatus === 'requested' || rideStatus === 'driver_found') {
          navigation.replace('PassengerNearbyCars', {
            pickupCoordinate: ride.pickupCoordinate,
            dropoffCoordinate: ride.dropoffCoordinate,
            intermediateStops: ride.intermediateStops || [],
            pickupLabel: ride.pickupLabel,
            dropoffLabel: ride.dropoffLabel,
            distanceKm: Number(ride?.estimatedDistanceKm || 0),
            estimatedMinutes: Number(ride?.estimatedMinutes || 0),
            estimatedAmount: Number(ride?.estimatedAmount || 0),
            selectedTier: ride.requestedTierKey || ride.requestedTierName
              ? {
                  tierKey: ride.requestedTierKey || '',
                  tierName: ride.requestedTierName || 'Ride',
                }
              : null,
            rideRequest: {
              ...ride,
              remainingSecondsCapturedAt: Date.now(),
            },
            nearbyDrivers: Array.isArray(data?.acceptedDrivers) ? data.acceptedDrivers : [],
          });
          return;
        }

        navigation.replace('PassengerRideTracking', {
          pickupCoordinate: ride.pickupCoordinate,
          dropoffCoordinate: ride.dropoffCoordinate,
          intermediateStops: ride.intermediateStops || [],
          pickupLabel: ride.pickupLabel,
          dropoffLabel: ride.dropoffLabel,
          estimatedAmount: Number(ride.estimatedAmount || 0),
          selectedTier: ride.requestedTierKey || ride.requestedTierName
            ? {
                tierKey: ride.requestedTierKey || '',
                tierName: ride.requestedTierName || 'Ride',
              }
            : null,
          driver: data?.assignedDriver || null,
          rideRequestId: ride.id,
        });
      } catch {
        // Polling remains as fallback.
      } finally {
        realtimeResumeInFlightRef.current = false;
      }
    };

    const initRealtime = async () => {
      try {
        const token = await getAuthToken();
        if (!token || !active) return;
        localSocket = connectRealtime(token);
        if (!localSocket) return;

        const handleRideUpdate = (payload = {}) => {
          const rideStatus = String(payload?.status || '').toLowerCase();
          if (!['driver_found', 'driver_assigned', 'driver_arrived', 'in_progress'].includes(rideStatus)) return;
          refreshCurrentRideFromRealtime();
        };

        localSocket.on('ride_status:updated', handleRideUpdate);
        localSocket.__passengerHomeCleanup = () => {
          localSocket?.off('ride_status:updated', handleRideUpdate);
        };
      } catch {
        // Polling remains as fallback.
      }
    };

    initRealtime();

    return () => {
      active = false;
      realtimeResumeInFlightRef.current = false;
      localSocket?.__passengerHomeCleanup?.();
    };
  }, [isFocused, navigation]);

  const pickupIsAutoRef = useRef(true);
  const lastLocationRefreshAtRef = useRef(0);
  const locationRefreshInFlightRef = useRef(false);
  const currentLocationCoordinateRef = useRef(null);
  const homeViewRef = useRef('landing');
  currentLocationCoordinateRef.current = currentLocationCoordinate;
  homeViewRef.current = homeView;

  // Re-read GPS when the passenger comes back to the app, so pickup follows them after they move.
  const refreshCurrentLocation = useCallback(async ({ force = false } = {}) => {
    if (locationRefreshInFlightRef.current) return;
    if (!force && Date.now() - lastLocationRefreshAtRef.current < LOCATION_REFRESH_MIN_INTERVAL_MS) return;
    locationRefreshInFlightRef.current = true;
    lastLocationRefreshAtRef.current = Date.now();
    try {
      const permission = await Location.getForegroundPermissionsAsync();
      if (!permission.granted) return;
      const current = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      const coordinate = { latitude: current.coords.latitude, longitude: current.coords.longitude };
      if (!isCoordinateInBulawayoServiceArea(coordinate)) return;

      const previous = currentLocationCoordinateRef.current;
      const movedMeters = previous ? calculateDistanceKm(previous, coordinate) * 1000 : Infinity;
      const moved = movedMeters >= LOCATION_REFRESH_MIN_MOVE_METERS;
      if (moved) setCurrentLocationCoordinate(coordinate);

      if (!(moved || force) || !pickupIsAutoRef.current || homeViewRef.current !== 'landing') return;
      const label = await getReadableLocationLabel('Pickup', coordinate);
      if (!pickupIsAutoRef.current) return;
      setPickupCoordinate(coordinate);
      setPickupLabel(label);
      setPickupQuery(label.replace('Pickup: ', ''));
      setLocationError('');
    } catch {
      // Keep the last known location.
    } finally {
      locationRefreshInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (isFocused) refreshCurrentLocation();
  }, [isFocused, refreshCurrentLocation]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') refreshCurrentLocation();
    });
    return () => subscription.remove();
  }, [refreshCurrentLocation]);

  useEffect(() => {
    let active = true;

    const loadCurrentLocation = async () => {
      try {
        const permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status !== 'granted') throw new Error('Location permission denied');
        const current = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
        if (!active) return;
        lastLocationRefreshAtRef.current = Date.now();

        const coordinate = {
          latitude: current.coords.latitude,
          longitude: current.coords.longitude,
        };
        if (!isCoordinateInBulawayoServiceArea(coordinate)) {
          setCurrentLocationCoordinate(null);
          setPickupCoordinate(null);
          setMapRegion(BULAWAYO_DEFAULT_REGION);
          setPickupLabel(`Choose pickup in ${SERVICE_AREA_LABEL}`);
          setPickupQuery('');
          setLocationError(`Trust Express currently supports rides within ${SERVICE_AREA_LABEL}.`);
          setTimeout(() => {
            mapRef.current?.animateToRegion(BULAWAYO_DEFAULT_REGION, 500);
          }, 50);
          return;
        }
        const label = await getReadableLocationLabel('Pickup', coordinate);
        const nextRegion = buildRouteRegion(coordinate, null);

        setCurrentLocationCoordinate(coordinate);
        setPickupCoordinate(coordinate);
        setMapRegion(nextRegion);
        setPickupLabel(label);
        setPickupQuery(label.replace('Pickup: ', ''));
        setLocationError('');
        setTimeout(() => {
          mapRef.current?.animateToRegion(nextRegion, 500);
        }, 50);
      } catch (error) {
        if (!active) return;
        setCurrentLocationCoordinate(null);
        setPickupCoordinate(null);
        setPickupLabel('Pickup location unavailable');
        setPickupQuery('');
        setLocationError(error?.message || 'We could not detect your location.');
      } finally {
        if (active) setLoadingLocation(false);
      }
    };

    loadCurrentLocation();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!route?.params?.resetRideDraftAt) return;
    clearDestination();
    setHomeView('landing');
    pickupIsAutoRef.current = true;
    refreshCurrentLocation({ force: true });
  }, [route?.params?.resetRideDraftAt]);

  useEffect(() => {
    const anchor = pickupCoordinate || currentLocationCoordinate;
    if (!anchor) return undefined;
    let active = true;

    const loadNearbyDrivers = async () => {
      try {
        const token = await getAuthToken();
        if (!token || !active) return;
        const data = await getNearbyPassengerDrivers(token, {
          latitude: anchor.latitude,
          longitude: anchor.longitude,
          radiusKm: 8,
        });
        if (!active) return;
        setNearbyDrivers(Array.isArray(data?.drivers) ? data.drivers : []);
      } catch {
        if (!active) return;
        setNearbyDrivers([]);
      }
    };

    loadNearbyDrivers();
    const interval = setInterval(loadNearbyDrivers, 15000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [currentLocationCoordinate, pickupCoordinate]);

  useEffect(() => {
    let active = true;
    const loadRecentTrips = async () => {
      try {
        const token = await getAuthToken();
        if (!token || !active) return;
        const data = await getPassengerRideHistory(token, { page: 1, limit: 6 });
        if (!active) return;
        const rides = Array.isArray(data?.rides) ? data.rides : [];
        const deduped = [];
        const seen = new Set();
        rides.forEach((ride) => {
          const dropoffLabel = stripRoutePrefix(ride?.dropoffLabel);
          const coord = toRideCoordinate(ride);
          const key = `${dropoffLabel}:${Number(coord?.latitude || 0).toFixed(4)}:${Number(coord?.longitude || 0).toFixed(4)}`;
          if (!dropoffLabel || !coord || seen.has(key)) return;
          seen.add(key);
          deduped.push({
            id: ride.id,
            title: dropoffLabel,
            coordinate: coord,
          });
        });
        setRecentTrips(deduped.slice(0, 4));
      } catch {
        if (!active) return;
        setRecentTrips([]);
      }
    };
    loadRecentTrips();
    return () => {
      active = false;
    };
  }, []);

  // Load Google route (polyline + route-based distance/duration for pricing)
  useEffect(() => {
    if (!pickupCoordinate || !dropoffCoordinate) {
      setRouteCoordinates([]);
      setRouteDistanceKm(null);
      setRouteDurationMinutes(null);
      setRouteReady(false);
      setRouteIsEstimated(false);
      setIsCalculating(false);
      return undefined;
    }

    let cancelled = false;

    const loadRoute = async () => {
      try {
        setIsCalculating(true);
        const token = await getAuthToken();
        const result = await fetchRideRoute(
          token,
          pickupCoordinate,
          dropoffCoordinate,
          intermediateStops.map((stop) => stop.coordinate).filter(Boolean),
        );
        if (cancelled) return;

        const usableResult = Number(result.distanceKm || 0) > 0
          ? result
          : buildEstimatedRideRoute(
              pickupCoordinate,
              dropoffCoordinate,
              intermediateStops.map((stop) => stop.coordinate).filter(Boolean),
            );
        const normalizedCoordinates = normalizeRouteCoordinates(usableResult.coordinates);
        setRouteCoordinates(normalizedCoordinates);
        setRouteDistanceKm(usableResult.distanceKm);
        setRouteDurationMinutes(usableResult.durationMinutes);
        setRouteIsEstimated(Boolean(usableResult.fallback));
        setRouteReady(Boolean(normalizedCoordinates.length > 1 && Number(usableResult.distanceKm || 0) > 0));
      } catch {
        if (cancelled) return;
        const fallback = buildEstimatedRideRoute(
          pickupCoordinate,
          dropoffCoordinate,
          intermediateStops.map((stop) => stop.coordinate).filter(Boolean),
        );
        const normalizedCoordinates = normalizeRouteCoordinates(fallback.coordinates);
        setRouteCoordinates(normalizedCoordinates);
        setRouteDistanceKm(fallback.distanceKm);
        setRouteDurationMinutes(fallback.durationMinutes);
        setRouteIsEstimated(true);
        setRouteReady(Boolean(normalizedCoordinates.length > 1 && Number(fallback.distanceKm || 0) > 0));
      } finally {
        if (!cancelled) setIsCalculating(false);
      }
    };

    loadRoute();

    return () => {
      cancelled = true;
    };
  }, [dropoffCoordinate, intermediateStops, pickupCoordinate]);

  useEffect(() => {
    if (!pickupCoordinate || !dropoffCoordinate) return undefined;
    const nextRegion = buildRouteRegion(
      pickupCoordinate,
      dropoffCoordinate,
      [
        ...intermediateStops.map((stop) => stop?.coordinate),
        ...(Array.isArray(routeCoordinates) ? routeCoordinates : []),
      ]
    );
    setMapRegion(nextRegion);
    const timeout = setTimeout(() => {
      mapRef.current?.animateToRegion?.(nextRegion, 400);
    }, 50);
    return () => clearTimeout(timeout);
  }, [dropoffCoordinate, intermediateStops, pickupCoordinate, routeCoordinates]);

  useEffect(() => {
    const stopMatch = /^stop-(\d+)$/.exec(String(activeField || ''));
    const stopIndex = stopMatch ? Number(stopMatch[1]) : -1;
    const query = (
      activeField === 'pickup'
        ? pickupQuery
        : activeField === 'destination'
          ? destinationQuery
          : String(intermediateStops[stopIndex]?.label || '')
    ).trim();
    if (!showRouteModal || query.length < PLACE_SEARCH_MIN_CHARS) {
      setSuggestions([]);
      setIsSearchingSuggestions(false);
      return undefined;
    }

    const originCoordinate = isCoordinateInBulawayoServiceArea(currentLocationCoordinate)
      ? currentLocationCoordinate
      : pickupCoordinate || BULAWAYO_CENTER_COORDINATE;
    const cacheKey = placeSearchCacheKey({
      field: activeField,
      query,
      originCoordinate,
    });
    const cachedSuggestions = getFreshCacheValue(
      placeSearchCacheRef.current,
      cacheKey,
      PLACE_SEARCH_CACHE_TTL_MS,
    );
    if (cachedSuggestions) {
      setSuggestions(cachedSuggestions);
      setIsSearchingSuggestions(false);
      return undefined;
    }

    searchTimeoutRef.current = setTimeout(async () => {
      setIsSearchingSuggestions(true);
      try {
        const token = await getAuthToken();
        const results = await searchZimbabweFirst(
          token,
          query,
          originCoordinate,
          placesSessionTokenRef.current,
        );
        const hydratedResults = await hydrateSuggestionDistances(
          results,
          originCoordinate,
        );
        setBoundedCacheValue(placeSearchCacheRef.current, cacheKey, hydratedResults);
        setSuggestions(hydratedResults);
      } catch (error) {
        setSuggestions([]);
      } finally {
        setIsSearchingSuggestions(false);
      }
    }, PLACE_SEARCH_DEBOUNCE_MS);

    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, [activeField, currentLocationCoordinate, destinationQuery, intermediateStops, pickupCoordinate, pickupQuery, showRouteModal]);

  const distanceKm = useMemo(
    () => (routeDistanceKm != null && routeDistanceKm > 0 ? routeDistanceKm : 0),
    [routeDistanceKm]
  );

  const estimatedMinutes = useMemo(
    () =>
      routeDurationMinutes != null && routeDurationMinutes > 0
        ? routeDurationMinutes
        : 0,
    [routeDurationMinutes]
  );

  const applyPickup = async (coordinate, label) => {
    if (!isCoordinateInBulawayoServiceArea(coordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Trust Express currently supports pickup points within ${SERVICE_AREA_LABEL}.`);
      return;
    }
    pickupIsAutoRef.current = currentLocationCoordinate
      ? calculateDistanceKm(currentLocationCoordinate, coordinate) * 1000 < LOCATION_REFRESH_MIN_MOVE_METERS
      : false;
    setRouteCoordinates([]);
    setRouteDistanceKm(null);
    setRouteDurationMinutes(null);
    setRouteReady(false);
    setRouteIsEstimated(false);
    setPickupCoordinate(coordinate);
    setPickupLabel(label);
    if (!pickupQuery.trim()) setPickupQuery(label.replace('Pickup: ', ''));
    const nextRegion = buildRouteRegion(coordinate, dropoffCoordinate);
    setMapRegion(nextRegion);
    mapRef.current?.animateToRegion(nextRegion, 500);
  };

  const applyDestination = async (coordinate, label, closeModal = false) => {
    if (!isCoordinateInBulawayoServiceArea(coordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Trust Express currently supports drop-off points within ${SERVICE_AREA_LABEL}.`);
      return;
    }
    setRouteCoordinates([]);
    setRouteDistanceKm(null);
    setRouteDurationMinutes(null);
    setRouteReady(false);
    setRouteIsEstimated(false);
    setDropoffCoordinate(coordinate);
    setDropoffLabel(label);
    setDestinationQuery(String(label || '').replace(/^Drop-?off:\s*/i, '').trim());
    const nextRegion = buildRouteRegion(pickupCoordinate, coordinate);
    setMapRegion(nextRegion);
    mapRef.current?.animateToRegion(nextRegion, 500);
    if (closeModal) setShowRouteModal(false);
  };

  useEffect(() => {
    const latitude = Number(route?.params?.sharedLocationCoordinate?.latitude);
    const longitude = Number(route?.params?.sharedLocationCoordinate?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;

    let active = true;
    const coordinate = { latitude, longitude };
    setHomeView('map');
    setActiveField('destination');

    getReadableLocationLabel('Drop-off', coordinate)
      .catch(() => 'Drop-off: Shared WhatsApp location')
      .then((label) => {
        if (!active) return;
        applyDestination(coordinate, label || 'Drop-off: Shared WhatsApp location');
        navigation.setParams({
          sharedLocationCoordinate: undefined,
          sharedLocationAt: undefined,
        });
      });

    return () => {
      active = false;
    };
  }, [route?.params?.sharedLocationAt]);

  const applyIntermediateStop = async (index, coordinate, label, closeModal = false) => {
    if (!isCoordinateInBulawayoServiceArea(coordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Trust Express currently supports stop points within ${SERVICE_AREA_LABEL}.`);
      return;
    }
    setRouteCoordinates([]);
    setRouteDistanceKm(null);
    setRouteDurationMinutes(null);
    setRouteReady(false);
    setRouteIsEstimated(false);
    setIntermediateStops((current) => {
      const nextStops = [...current];
      nextStops[index] = {
        label,
        coordinate,
      };
      return nextStops.filter(Boolean).slice(0, MAX_INTERMEDIATE_STOPS);
    });
    const nextRegion = buildRouteRegion(pickupCoordinate, dropoffCoordinate || coordinate);
    setMapRegion(nextRegion);
    mapRef.current?.animateToRegion(nextRegion, 500);
    if (closeModal) setShowRouteModal(false);
  };

  const addIntermediateStopSlot = () => {
    setIntermediateStops((current) => {
      if (current.length >= MAX_INTERMEDIATE_STOPS) return current;
      return [...current, { label: '', coordinate: null }];
    });
  };

  const removeIntermediateStop = (index) => {
    setRouteCoordinates([]);
    setRouteDistanceKm(null);
    setRouteDurationMinutes(null);
    setRouteReady(false);
    setRouteIsEstimated(false);
    setIntermediateStops((current) => current.filter((_, itemIndex) => itemIndex !== index));
  };

  const handleMapPress = async (event) => {
    if (!showRouteModal) return;
    const coordinate = event.nativeEvent.coordinate;
    if (!isCoordinateInBulawayoServiceArea(coordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Please choose a location inside ${SERVICE_AREA_LABEL}.`);
      return;
    }
    const isPickupField = activeField === 'pickup';
    const isDestinationField = activeField === 'destination';
    const stopMatch = /^stop-(\d+)$/.exec(String(activeField || ''));
    const stopIndex = stopMatch ? Number(stopMatch[1]) : -1;
    const stopLabelPrefix = stopIndex >= 0 ? `Stop ${stopIndex + 1}` : 'Drop-off';
    const label = await getReadableLocationLabel(isPickupField ? 'Pickup' : (isDestinationField ? 'Drop-off' : stopLabelPrefix), coordinate);

    if (isPickupField) {
      await applyPickup(coordinate, label);
      setPickupQuery(label.replace('Pickup: ', ''));
    } else if (stopIndex >= 0) {
      await applyIntermediateStop(stopIndex, coordinate, label, true);
    } else {
      await applyDestination(coordinate, label, true);
      setDestinationQuery(label.replace('Drop-off: ', ''));
    }
  };

  const handleSelectSuggestion = async (suggestion) => {
    let resolvedSuggestion = suggestion;

    if (!resolvedSuggestion.coordinate && resolvedSuggestion.placeId) {
      const detailsCacheKey = String(resolvedSuggestion.placeId);
      let details = getFreshCacheValue(
        placeDetailsCacheRef.current,
        detailsCacheKey,
        PLACE_DETAILS_CACHE_TTL_MS,
      );
      if (!details) {
        try {
          const token = await getAuthToken();
          const data = token
            ? await getPlaceDetails(token, {
                placeId: resolvedSuggestion.placeId,
                sessionToken: placesSessionTokenRef.current,
                cacheTtlSeconds: PLACE_DETAILS_CACHE_TTL_MS / 1000,
              })
            : null;
          details = data?.place || null;
          if (details) {
            setBoundedCacheValue(placeDetailsCacheRef.current, detailsCacheKey, details);
          }
        } catch {
          details = null;
        }
      }

      if (!details?.coordinate) {
        Alert.alert('Location unavailable', 'We could not load that place. Please try another result.');
        return;
      }

        resolvedSuggestion = {
          ...resolvedSuggestion,
          coordinate: details.coordinate,
          title: details.title || resolvedSuggestion.title,
          subtitle: details.subtitle || resolvedSuggestion.subtitle,
          distanceKm: currentLocationCoordinate
            ? calculateDistanceKm(currentLocationCoordinate, details.coordinate)
            : pickupCoordinate
              ? calculateDistanceKm(pickupCoordinate, details.coordinate)
              : 0,
        };
      }

    if (!resolvedSuggestion.coordinate) {
      Alert.alert('Location unavailable', 'We could not load that place. Please try another result.');
      return;
    }
    if (!isCoordinateInBulawayoServiceArea(resolvedSuggestion.coordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Please choose a place inside ${SERVICE_AREA_LABEL}.`);
      return;
    }

    const stopMatch = /^stop-(\d+)$/.exec(String(activeField || ''));
    const stopIndex = stopMatch ? Number(stopMatch[1]) : -1;

    if (activeField === 'pickup') {
      await applyPickup(resolvedSuggestion.coordinate, `Pickup: ${resolvedSuggestion.title}`);
      setPickupQuery(resolvedSuggestion.title);
    } else if (stopIndex >= 0) {
      await applyIntermediateStop(stopIndex, resolvedSuggestion.coordinate, `Stop ${stopIndex + 1}: ${resolvedSuggestion.title}`, true);
    } else {
      await applyDestination(resolvedSuggestion.coordinate, `Drop-off: ${resolvedSuggestion.title}`, true);
      setDestinationQuery(resolvedSuggestion.title);
    }
    setSuggestions([]);
    placesSessionTokenRef.current = generatePlacesSessionToken();
  };

  const openRouteModal = () => {
    setActiveField('destination');
    placesSessionTokenRef.current = generatePlacesSessionToken();
    setShowRouteModal(true);
  };

  const clearDestination = () => {
    setDropoffCoordinate(null);
    setDropoffLabel('Choose destination');
    setIntermediateStops([]);
    setDestinationQuery('');
    setRouteCoordinates([]);
    setRouteDistanceKm(null);
    setRouteDurationMinutes(null);
    setRouteReady(false);
    setRouteIsEstimated(false);
    const nextRegion = buildRouteRegion(pickupCoordinate, null);
    setMapRegion(nextRegion);
    mapRef.current?.animateToRegion(nextRegion, 400);
  };

  const openChooseRideScreen = () => {
    if (!pickupCoordinate || !dropoffCoordinate) {
      Alert.alert('Missing route', 'Set your pickup and destination first.');
      return;
    }
    if (!isCoordinateInBulawayoServiceArea(pickupCoordinate) || !isCoordinateInBulawayoServiceArea(dropoffCoordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Trust Express currently supports rides within ${SERVICE_AREA_LABEL}.`);
      return;
    }
    if (!routeReady || !(routeDistanceKm > 0)) {
      Alert.alert('Calculating road distance', 'Please wait for the road distance to finish calculating, then choose your ride.');
      return;
    }
    if (!Array.isArray(routeCoordinates) || routeCoordinates.length < 2) {
      Alert.alert('Route unavailable', 'We could not load the real driving route yet. Please wait a moment and try again.');
      return;
    }

    navigation.navigate('PassengerChooseRide', {
      pickupCoordinate,
      dropoffCoordinate,
      intermediateStops: intermediateStops.filter((stop) => stop?.coordinate && stop?.label),
      pickupLabel,
      dropoffLabel,
      routeCoordinates,
      distanceKm,
      estimatedMinutes,
    });
  };

  const openHireRequestScreen = () => {
    if (!pickupCoordinate || !dropoffCoordinate) {
      Alert.alert('Missing route', 'Set your pickup and destination on the map first.');
      return;
    }
    if (!isCoordinateInBulawayoServiceArea(pickupCoordinate) || !isCoordinateInBulawayoServiceArea(dropoffCoordinate)) {
      Alert.alert(SERVICE_AREA_TITLE, `Trust Express currently supports hiring within ${SERVICE_AREA_LABEL}.`);
      return;
    }
    navigation.navigate('PassengerHireCreate', {
      category: 'truck',
      pickupLabel: pickupLabel.replace(/^Pickup:\s*/i, ''),
      dropoffLabel: dropoffLabel.replace(/^Drop-off:\s*/i, ''),
      pickupCoordinate,
      dropoffCoordinate,
      distanceKm: routeDistanceKm > 0 ? routeDistanceKm : null,
      estimatedMinutes: routeDurationMinutes > 0 ? routeDurationMinutes : estimatedMinutes,
    });
  };

  useEffect(() => {
    if (homeView !== 'map' || !pickupCoordinate || !dropoffCoordinate) return undefined;
    const fitCoordinates = [
      pickupCoordinate,
      dropoffCoordinate,
      ...intermediateStops.map((stop) => stop?.coordinate),
      ...routeCoordinates.filter((_, index) => index % 10 === 0),
    ].filter(Boolean);
    const timeout = setTimeout(() => {
      try {
        mapRef.current?.fitToCoordinates?.(fitCoordinates, {
          edgePadding: { top: 170, right: 50, bottom: 300, left: 50 },
          animated: true,
        });
      } catch {
        // Region-based centering from applyDestination remains as fallback.
      }
    }, 250);
    return () => clearTimeout(timeout);
  }, [homeView, pickupCoordinate, dropoffCoordinate, intermediateStops, routeCoordinates]);

  const openBookingMap = (mode = 'ride', { search = false } = {}) => {
    setTripMode(mode);
    setHomeView('map');
    if (search) openRouteModal();
  };

  const openRecentTrip = (trip) => {
    setTripMode('ride');
    setHomeView('map');
    applyDestination(trip.coordinate, `Drop-off: ${trip.title}`);
  };

  const userInitial = (user?.firstName || user?.fullName || 'T').trim().charAt(0).toUpperCase();

  return (
    <SafeAreaView className="flex-1 bg-white" edges={['top', 'left', 'right']}>
      <View className="flex-1 bg-[#eef4ff]">
        <MapView
          ref={mapRef}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
          initialRegion={mapRegion}
          maxBounds={BULAWAYO_GEO_LOCK_ENABLED ? BULAWAYO_SERVICE_BOUNDS_ARRAY : undefined}
          onPress={handleMapPress}
          showsCompass={false}
          toolbarEnabled={false}
          scrollEnabled
          zoomEnabled
          rotateEnabled={false}
          pitchEnabled={false}
          showsUserLocation={false}
        >
          {currentLocationCoordinate ? (
            <Marker
              coordinate={currentLocationCoordinate}
              title="Your location"
              anchor={{ x: 0.5, y: 0.5 }}
              tracksViewChanges={false}
            >
              <View className="h-12 w-12 items-center justify-center rounded-full" style={{ backgroundColor: 'rgba(37,99,235,0.18)' }}>
                <View className="h-5 w-5 rounded-full border-[3px] border-white bg-[#2563eb]" />
              </View>
            </Marker>
          ) : null}
          {nearbyDrivers.map((driver) => (
            <Marker
              key={driver.id}
              coordinate={driver.coordinate}
              title={driver.carName || 'Nearby car'}
              description={driver.tierName || 'Nearby driver'}
              tracksViewChanges={false}
            >
              <View className="items-center">
                <View className="h-11 w-11 items-center justify-center rounded-full border-2 border-white bg-[#111827]">
                  <Ionicons name="car" size={20} color="#fff" />
                </View>
              </View>
            </Marker>
          ))}
          {pickupCoordinate && (dropoffCoordinate || !areCoordinatesClose(pickupCoordinate, currentLocationCoordinate)) ? (
            <LetterMarker coordinate={pickupCoordinate} title="Pickup" letter="A" color={PIN_COLORS.start} />
          ) : null}
          {intermediateStops.map((stop, index) => (
            stop?.coordinate ? (
              <LetterMarker
                key={`stop-${index}`}
                coordinate={stop.coordinate}
                title={stop.label || `Stop ${index + 1}`}
                letter={stopLetter(index)}
                color={PIN_COLORS.stop}
              />
            ) : null
          ))}
          {dropoffCoordinate ? (
            <LetterMarker coordinate={dropoffCoordinate} title="Drop-off" letter="B" color={PIN_COLORS.finish} />
          ) : null}
          {pickupCoordinate && dropoffCoordinate ? (
            routeCoordinates.length > 1 ? (
              <>
                <Polyline
                  coordinates={routeCoordinates}
                  strokeColor="rgba(37,99,235,0.22)"
                  strokeWidth={10}
                />
                <Polyline
                  coordinates={routeCoordinates}
                  strokeColor={PRIMARY_BLUE}
                  strokeWidth={5}
                />
              </>
            ) : null
          ) : null}
        </MapView>

        <View style={{ paddingTop: 10 }} className="px-4">
          <View className="rounded-2xl bg-white" style={HOME_CARD_BORDER}>
            <TouchableOpacity
              onPress={openRouteModal}
              activeOpacity={0.8}
              className="flex-row items-center px-4 py-3.5"
            >
              <TouchableOpacity onPress={() => setHomeView('landing')} hitSlop={10} className="mr-3">
                <Ionicons name="arrow-back" size={21} color="#111827" />
              </TouchableOpacity>
              <Text className="flex-1 text-[15px] font-semibold text-gray-900" numberOfLines={1}>
                {loadingLocation ? 'Finding your location...' : (pickupLabel.replace('Pickup: ', '') || 'Your location')}
              </Text>
            </TouchableOpacity>
            {dropoffCoordinate ? (
              <>
                <View className="ml-12 h-px bg-gray-100" />
                <TouchableOpacity
                  onPress={openRouteModal}
                  activeOpacity={0.8}
                  className="flex-row items-center px-4 py-3.5"
                >
                  <View className="mr-3 h-[21px] w-[21px] items-center justify-center rounded-full" style={{ backgroundColor: PIN_COLORS.finish }}>
                    <Text className="text-[11px] font-extrabold text-white">B</Text>
                  </View>
                  <Text className="flex-1 text-[15px] font-semibold text-gray-900" numberOfLines={1}>
                    {dropoffLabel.replace('Drop-off: ', '')}
                  </Text>
                  <Ionicons name="add" size={22} color="#6b7280" />
                </TouchableOpacity>
              </>
            ) : null}
          </View>
          {intermediateStops.some((stop) => stop?.label) ? (
            <View className="mt-2 self-start rounded-full bg-white px-3 py-1" style={HOME_CARD_BORDER}>
              <Text className="text-[12px] font-semibold text-amber-700">
                {intermediateStops.filter((stop) => stop?.label).length} stop{intermediateStops.filter((stop) => stop?.label).length === 1 ? '' : 's'} added
              </Text>
            </View>
          ) : null}
        </View>

        <View
          className="mt-auto rounded-t-[28px] bg-white px-5 pt-3"
          style={[HOME_SHEET_BORDER, { paddingBottom: Math.max(insets.bottom, 12) + 4 }]}
        >
          <View className="mb-3 h-1 w-10 self-center rounded-full bg-gray-200" />

          {dropoffCoordinate ? (
            <View>
              <View className="flex-row items-center">
                <View className="h-10 w-10 items-center justify-center rounded-full bg-[#eef4ff]">
                  <Ionicons name="location" size={20} color={PRIMARY_BLUE} />
                </View>
                <View className="ml-3 flex-1">
                  <Text className="text-[16px] font-bold text-gray-900" numberOfLines={1}>
                    {dropoffLabel.replace('Drop-off: ', '')}
                  </Text>
                  <Text className="mt-0.5 text-[13px] text-gray-500">
                    {routeDistanceKm > 0
                      ? `${routeIsEstimated ? 'Estimated · ' : ''}${distanceKm.toFixed(1)} km · ${estimatedMinutes} min`
                      : 'Calculating road distance...'}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={clearDestination}
                  className="h-9 w-9 items-center justify-center rounded-full bg-[#f3f4f6]"
                >
                  <Ionicons name="close" size={18} color="#111827" />
                </TouchableOpacity>
              </View>
              {tripMode === 'hire' ? (
                <Text className="mt-3 text-[12px] text-gray-500">
                  Next: add vehicle specs, notes and your offer fee.
                </Text>
              ) : null}
              <TouchableOpacity
                onPress={tripMode === 'hire' ? openHireRequestScreen : openChooseRideScreen}
                disabled={
                  tripMode === 'ride'
                    ? (loadingLocation || !routeReady)
                    : (loadingLocation || !pickupCoordinate || !dropoffCoordinate)
                }
                className="mt-4 h-14 items-center justify-center rounded-2xl"
                style={{
                  backgroundColor: (
                    tripMode === 'ride'
                      ? (loadingLocation || !routeReady)
                      : (loadingLocation || !pickupCoordinate || !dropoffCoordinate)
                  ) ? '#93c5fd' : PRIMARY_BLUE,
                }}
              >
                {tripMode === 'ride' && !routeReady ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text className="text-[17px] font-bold text-white">
                    {tripMode === 'hire' ? 'Continue hire request' : 'Choose ride'}
                  </Text>
                )}
              </TouchableOpacity>
            </View>
          ) : (
            <View>
              <TouchableOpacity
                onPress={openRouteModal}
                activeOpacity={0.8}
                className="flex-row items-center justify-between"
              >
                <Text className="text-[24px] font-extrabold text-gray-950">Where to?</Text>
                <View className="h-10 w-10 items-center justify-center rounded-full bg-[#f3f4f6]">
                  <Ionicons name="search" size={19} color="#111827" />
                </View>
              </TouchableOpacity>

              <View className="mt-2">
                {recentTrips.length ? (
                  recentTrips.slice(0, 4).map((trip, index, list) => (
                    <TouchableOpacity
                      key={trip.id}
                      onPress={() => applyDestination(trip.coordinate, `Drop-off: ${trip.title}`)}
                      activeOpacity={0.7}
                      className="flex-row items-center py-3"
                      style={index < list.length - 1 ? { borderBottomWidth: 1, borderBottomColor: '#f3f4f6' } : undefined}
                    >
                      <View className="h-9 w-9 items-center justify-center rounded-full bg-[#f3f4f6]">
                        <Ionicons name="time-outline" size={18} color="#374151" />
                      </View>
                      <View className="ml-3 flex-1">
                        <Text className="text-[15px] font-semibold text-gray-900" numberOfLines={1}>{trip.title}</Text>
                        <Text className="text-[12px] text-gray-400">Previous ride</Text>
                      </View>
                    </TouchableOpacity>
                  ))
                ) : (
                  <TouchableOpacity onPress={openRouteModal} activeOpacity={0.7} className="flex-row items-center py-3">
                    <View className="h-9 w-9 items-center justify-center rounded-full bg-[#f3f4f6]">
                      <Ionicons name="search" size={18} color="#374151" />
                    </View>
                    <View className="ml-3 flex-1">
                      <Text className="text-[15px] font-semibold text-gray-900">Search for a destination</Text>
                      <Text className="text-[12px] text-gray-400">Your previous rides will show here</Text>
                    </View>
                  </TouchableOpacity>
                )}
              </View>

              {locationError ? (
                <View className="mt-2 flex-row rounded-2xl bg-amber-50 px-4 py-3">
                  <Ionicons name="location-outline" size={18} color="#b45309" />
                  <Text className="ml-2.5 flex-1 text-[13px] text-amber-800">
                    Location unavailable. Turn it on, or tap the bar above to set your pickup.
                  </Text>
                </View>
              ) : null}
            </View>
          )}
        </View>

        {false ? (
        <View
          className="mt-auto rounded-t-[32px] bg-[#f8f8f6] px-0 pt-3"
          style={{ display: 'none', marginBottom: tabBarHeight + 52, minHeight: dropoffCoordinate ? 540 : 250 }}
        >
          <View className="items-center">
            <View className="h-2 w-16 rounded-full bg-gray-300" />
          </View>

          {dropoffCoordinate ? (
            <>
              <View className="mt-3 border-b border-gray-200 px-5 pb-4">
                <View className="relative items-center justify-center">
                  <Text className="text-[18px] font-bold text-gray-950">Choose a ride</Text>
                  <TouchableOpacity
                    onPress={clearDestination}
                    className="absolute right-0 h-9 w-9 items-center justify-center rounded-full bg-white"
                  >
                    <Ionicons name="close" size={18} color="#111827" />
                  </TouchableOpacity>
                </View>
              </View>

              <View className="px-5 pt-4">
                <TouchableOpacity
                  onPress={openRouteModal}
                  activeOpacity={0.85}
                  className="rounded-[20px] bg-white px-4 py-4"
                >
                  <View className="flex-row items-center justify-between">
                    <View className="flex-1 pr-4">
                      <Text className="text-sm font-medium text-gray-400">Drop-off</Text>
                      <Text numberOfLines={1} className="mt-1 text-[18px] font-semibold text-gray-950">
                        {dropoffLabel.replace('Drop-off: ', '')}
                      </Text>
                    </View>
                    <Ionicons name="chevron-forward" size={20} color="#111827" />
                  </View>
                </TouchableOpacity>
              </View>

              <View className="mt-3 px-5 rounded-[24px] bg-white py-4">
                <View className="flex-row items-center justify-between">
                  <View className="flex-1 pr-4">
                    <Text className="text-sm font-semibold uppercase tracking-[1px] text-gray-400">Trip</Text>
                    <Text className="mt-1 text-base font-semibold text-gray-900">
                      {routeDistanceKm > 0
                        ? `${routeIsEstimated ? 'Estimated • ' : ''}${distanceKm.toFixed(1)} km • ${estimatedMinutes} min away`
                        : 'Calculating road distance...'}
                    </Text>
                  </View>
                  <Text className="text-[28px] font-bold text-gray-950">{formatMarketCurrency(estimatedAmount, selectedTier?.currencyCode)}</Text>
                </View>
              </View>

              <View className="mt-4 flex-1 px-5">
                {loadingTiers ? (
                  <View className="rounded-[24px] bg-white px-4 py-5">
                    <ActivityIndicator size="small" color={PRIMARY_BLUE} />
                  </View>
                ) : tiersError ? (
                  <View className="rounded-[24px] bg-white px-4 py-5">
                    <Text className="text-base font-semibold text-gray-900">Ride tiers unavailable</Text>
                    <Text className="mt-2 text-sm text-gray-500">{tiersError}</Text>
                    <TouchableOpacity
                      onPress={() => {
                        setLoadingTiers(true);
                        setTiersError('');
                        setTiers([]);                        
                        setSelectedTierKey('');
                        const rerun = async () => {
                          let token = null;
                          for (let attempt = 0; attempt < 3; attempt += 1) {
                            token = await getAuthToken();
                            if (token) break;
                            await new Promise((resolve) => setTimeout(resolve, 450));
                          }
                          if (!token) throw new Error('We are still finishing your sign-in. Please wait a moment and try again.');
                          const data = await getPassengerRideOptions(token, pickupCoordinate);
                          const nextTiers = Array.isArray(data?.tiers) ? data.tiers : [];
                          setTiers(nextTiers);
                          setSelectedTierKey(nextTiers[0]?.tierKey || '');
                          setTiersError(nextTiers.length === 0 ? 'No ride tiers are configured yet. Please ask the admin to add pricing tiers.' : '');
                        };
                        rerun()
                          .catch((error) => setTiersError(error?.message || 'Could not load ride tiers right now.'))
                          .finally(() => setLoadingTiers(false));
                      }}
                      className="mt-4 self-start rounded-full bg-[#eef5ff] px-4 py-2"
                    >
                      <Text style={{ color: PRIMARY_BLUE }} className="text-sm font-semibold">Try again</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <ScrollView
                    style={{ maxHeight: 280 }}
                    contentContainerStyle={{ paddingBottom: 8 }}
                    showsVerticalScrollIndicator={false}
                  >
                    {tiers.map((tier) => {
                      const selected = selectedTierKey === tier.tierKey;
                      const tierAmount = Math.ceil(
                        Math.max(
                          Number(tier.baseFare || 0) + (distanceKm * Number(tier.pricePerKm || 0)),
                          Number(tier.minimumFare || 0),
                        ),
                      );

                      return (
                        <TouchableOpacity
                          key={tier.tierKey}
                          onPress={() => setSelectedTierKey(tier.tierKey)}
                          className="mb-3 rounded-[24px] bg-white px-4 py-4"
                          style={{ borderWidth: selected ? 2 : 1, borderColor: selected ? '#111827' : '#e5e7eb' }}
                        >
                          <View className="flex-row items-center">
                            <View className="h-16 w-[76px] items-center justify-center">
                              <RideTierCarIcon tier={tier} size={44} />
                            </View>
                            <View className="ml-4 flex-1 pr-3">
                              <Text className="text-[22px] font-bold text-gray-950">{tier.tierName}</Text>
                              <Text className="mt-1 text-sm text-gray-500">
                                {estimatedMinutes} min away • {tier.regionName || 'Available now'}
                              </Text>
                            </View>
                            {routeDistanceKm > 0 ? (
                              <Text className="text-[22px] font-bold text-gray-950">{formatMarketCurrency(tierAmount, tier?.currencyCode)}</Text>
                            ) : isCalculating ? (
                              <ActivityIndicator size="small" color="#9ca3af" />
                            ) : (
                              <Text className="text-[15px] font-semibold text-gray-400">—</Text>
                            )}
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}
              </View>

              <View className="border-t border-gray-200 px-5 pb-6 pt-4">
                <TouchableOpacity
                  onPress={handleFindRide}
                  disabled={loadingLocation || loadingTiers || !routeReady || isSubmittingRide || tiers.length === 0}
                  className="h-16 items-center justify-center rounded-[22px]"
                  style={{ backgroundColor: loadingLocation || loadingTiers || !routeReady || isSubmittingRide || tiers.length === 0 ? '#93c5fd' : '#111827' }}
                >
                  {(!routeReady && isCalculating) || isSubmittingRide ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text className="text-xl font-bold text-white">
                      {selectedTier ? `Choose ${selectedTier.tierName}` : 'Find a driver'}
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            </>
          ) : null}
        </View>
        ) : null}

        {homeView === 'landing' ? (
          <View className="absolute inset-0 bg-white">
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 6, paddingBottom: 24 }}
            >
              <View className="flex-row items-center justify-between">
                <View style={{ width: 120, height: 42, overflow: 'hidden' }}>
                  <Image
                    source={require('../../assets/logo.png')}
                    style={{ width: 120, height: 42 }}
                    resizeMode="cover"
                  />
                </View>
                <TouchableOpacity
                  onPress={() => navigation.navigate('PassengerAccount', { screen: 'PassengerAccountMain' })}
                  className="h-10 w-10 items-center justify-center rounded-full"
                  style={{ backgroundColor: '#eef4ff' }}
                >
                  <Text className="text-[16px] font-bold" style={{ color: PRIMARY_BLUE }}>{userInitial}</Text>
                </TouchableOpacity>
              </View>

              <View className="mt-4 rounded-2xl border border-gray-200 bg-white" style={HOME_CARD_BORDER}>
                <TouchableOpacity
                  onPress={() => openBookingMap('ride', { search: true })}
                  activeOpacity={0.8}
                  className="flex-row items-center px-4 py-4"
                >
                  <Ionicons name="search" size={20} color="#111827" />
                  <Text className="ml-3 flex-1 text-[17px] font-semibold text-gray-500">Where to?</Text>
                </TouchableOpacity>
                <View className="h-px bg-gray-100" />
                {recentTrips.length ? (
                  <View className="flex-row">
                    {recentTrips.slice(0, 2).map((trip, index) => (
                      <TouchableOpacity
                        key={trip.id}
                        onPress={() => openRecentTrip(trip)}
                        activeOpacity={0.7}
                        className="flex-1 flex-row items-center px-4 py-3"
                        style={index === 0 && recentTrips.length > 1 ? { borderRightWidth: 1, borderRightColor: '#f3f4f6' } : undefined}
                      >
                        <Ionicons name="time-outline" size={17} color="#374151" />
                        <Text className="ml-2 flex-1 text-[14px] font-medium text-gray-800" numberOfLines={1}>
                          {trip.title}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                ) : (
                  <TouchableOpacity
                    onPress={() => openBookingMap('ride')}
                    activeOpacity={0.7}
                    className="flex-row items-center px-4 py-3"
                  >
                    <Ionicons name="navigate-outline" size={17} color="#374151" />
                    <Text className="ml-2 flex-1 text-[14px] font-medium text-gray-800" numberOfLines={1}>
                      {pickupLabel.replace('Pickup: ', '')}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>

              {getMarket().countryCode !== 'ZA' ? (
                <View className="mt-4 flex-row gap-3">
                  <TouchableOpacity
                    onPress={() => openBookingMap('ride')}
                    activeOpacity={0.85}
                    className="flex-1 rounded-2xl px-4 pb-4 pt-3"
                    style={{ backgroundColor: '#eef4ff' }}
                  >
                    <Image
                      source={require('../../assets/car white.png')}
                      style={{ width: 72, height: 46 }}
                      resizeMode="contain"
                    />
                    <Text className="mt-2 text-[17px] font-bold text-gray-900">Normal ride</Text>
                    <Text className="mt-0.5 text-[12px] text-gray-600">Get around town at a fair price</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => openBookingMap('hire', { search: true })}
                    activeOpacity={0.85}
                    className="flex-1 rounded-2xl px-4 pb-4 pt-3"
                    style={{ backgroundColor: '#fff7ed' }}
                  >
                    <Image
                      source={require('../../assets/truck.png')}
                      style={{ width: 72, height: 46 }}
                      resizeMode="contain"
                    />
                    <Text className="mt-2 text-[17px] font-bold text-gray-900">Truck hire</Text>
                    <Text className="mt-0.5 text-[12px] text-gray-600">Moving, deliveries and loads</Text>
                  </TouchableOpacity>
                </View>
              ) : null}

              <View className="mt-4 flex-row gap-3">
                {[
                  { key: 'trips', icon: 'receipt', label: 'My trips', onPress: () => navigation.navigate('PassengerActivity') },
                  ...(getMarket().supportsSmileCash ? [{
                    key: 'smile',
                    icon: 'wallet',
                    label: 'Smile Cash',
                    onPress: () => navigation.navigate('PassengerAccount', { screen: 'PassengerSmileCash', initial: false }),
                  }] : []),
                  {
                    key: 'help',
                    icon: 'chatbubble-ellipses',
                    label: 'Help',
                    onPress: () => navigation.navigate('PassengerAccount', { screen: 'PassengerSupportChat', initial: false }),
                  },
                ].map((service) => (
                  <TouchableOpacity
                    key={service.key}
                    onPress={service.onPress}
                    activeOpacity={0.8}
                    className="flex-1 items-center rounded-2xl bg-[#f3f4f6] py-4"
                  >
                    <View className="h-11 w-11 items-center justify-center rounded-full bg-white">
                      <Ionicons name={service.icon} size={21} color={PRIMARY_BLUE} />
                    </View>
                    <Text className="mt-2 text-[13px] font-semibold text-gray-900">{service.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <TouchableOpacity
                onPress={() => navigation.navigate('PassengerAccount', { screen: 'PassengerReferrals', initial: false })}
                activeOpacity={0.9}
                className="mt-4 flex-row items-center overflow-hidden rounded-2xl px-4 py-5"
                style={{ backgroundColor: PRIMARY_BLUE }}
              >
                <View className="flex-1 pr-2">
                  <Text className="text-[19px] font-extrabold leading-6 text-white">Invite friends to{'\n'}Trust Express</Text>
                  <Text className="mt-1 text-[13px] text-blue-100">Share your code and earn rewards</Text>
                  <View className="mt-3 self-start rounded-full bg-white px-4 py-1.5">
                    <Text className="text-[13px] font-bold" style={{ color: PRIMARY_BLUE }}>Invite</Text>
                  </View>
                </View>
                <Image
                  source={require('../../assets/car white.png')}
                  style={{ width: 110, height: 70 }}
                  resizeMode="contain"
                />
              </TouchableOpacity>

              {locationError ? (
                <View className="mt-4 flex-row rounded-2xl bg-amber-50 px-4 py-3">
                  <Ionicons name="location-outline" size={18} color="#b45309" />
                  <Text className="ml-2.5 flex-1 text-[13px] text-amber-800">
                    Location is off. Turn it on so drivers can find your pickup.
                  </Text>
                </View>
              ) : null}
            </ScrollView>
          </View>
        ) : null}

        <Modal visible={showRouteModal} animationType="slide" transparent onRequestClose={() => setShowRouteModal(false)}>
          <SafeAreaView className="flex-1 bg-black/20">
            <KeyboardAvoidingView
              behavior={Platform.OS === 'ios' ? 'padding' : undefined}
              className="flex-1 justify-start"
            >
              <View
                className="flex-1 rounded-t-[32px] bg-[#f5f7fb] px-5"
                style={{
                  paddingTop: insets.top + 12,
                  paddingBottom: Math.max(insets.bottom + 24, 36),
                }}
              >
                <View className="items-center">
                  <View className="h-2 w-16 rounded-full bg-gray-300" />
                </View>

                <View className="mt-4 flex-row items-center justify-between">
                  <Text className="text-2xl font-bold text-gray-900">Enter your route</Text>
                  <TouchableOpacity
                    onPress={() => setShowRouteModal(false)}
                    className="h-12 w-12 items-center justify-center rounded-full bg-[#ececf1]"
                  >
                    <Ionicons name="close" size={24} color="#111827" />
                  </TouchableOpacity>
                </View>

                <View
                  className="mt-5 rounded-[22px] bg-[#eef5ff] px-4 py-3"
                  style={{ borderWidth: 1, borderColor: '#bfdbfe' }}
                >
                  <View className="flex-row items-center">
                    <View className="h-4 w-4 rounded-full border-[4px] border-green-600" />
                    <View className="ml-4 flex-1">
                      <Text className="text-sm text-gray-500">From</Text>
                      <TextInput
                        className="mt-1 text-xl text-gray-900"
                        placeholder="Pickup location"
                        value={pickupQuery}
                        onFocus={() => setActiveField('pickup')}
                        onChangeText={setPickupQuery}
                        returnKeyType="search"
                      />
                    </View>
                  </View>
                </View>

                <View
                  className="mt-3 rounded-[22px] bg-white px-4 py-3"
                  style={{ borderWidth: 1, borderColor: '#bfdbfe' }}
                >
                  <View className="flex-row items-center">
                    <Ionicons name="search" size={22} color="#111827" />
                    <View className="ml-4 flex-1">
                      <Text className="text-sm text-gray-500">To</Text>
                      <TextInput
                        className="mt-1 text-xl text-gray-900"
                        placeholder="Search destination"
                        value={destinationQuery}
                        onFocus={() => setActiveField('destination')}
                        onChangeText={setDestinationQuery}
                        returnKeyType="search"
                      />
                    </View>
                    {(activeField === 'pickup' ? pickupQuery : destinationQuery) ? (
                      <TouchableOpacity
                        onPress={() => {
                          if (activeField === 'pickup') setPickupQuery('');
                          else if (activeField === 'destination') setDestinationQuery('');
                          else {
                            const stopMatch = /^stop-(\d+)$/.exec(String(activeField || ''));
                            const stopIndex = stopMatch ? Number(stopMatch[1]) : -1;
                            if (stopIndex >= 0) {
                              setIntermediateStops((current) => current.map((item, itemIndex) => (
                                itemIndex === stopIndex ? { ...item, label: '', coordinate: null } : item
                              )));
                            }
                          }
                          setSuggestions([]);
                        }}
                      >
                        <Ionicons name="close-circle" size={26} color="#6b7280" />
                      </TouchableOpacity>
                    ) : null}
                  </View>
                </View>

                {intermediateStops.map((stop, index) => (
                  <View
                    key={`stop-field-${index}`}
                    className="mt-3 rounded-[22px] bg-white px-4 py-3"
                    style={{ borderWidth: 1, borderColor: '#fde68a' }}
                  >
                    <View className="flex-row items-center">
                      <Ionicons name="flag-outline" size={22} color="#d97706" />
                      <View className="ml-4 flex-1">
                        <Text className="text-sm text-gray-500">Stop {index + 1}</Text>
                        <TextInput
                          className="mt-1 text-xl text-gray-900"
                          placeholder={`Search stop ${index + 1}`}
                          value={String(stop?.label || '').replace(/^Stop \d+:\s*/i, '')}
                          onFocus={() => setActiveField(`stop-${index}`)}
                          onChangeText={(value) => {
                            setIntermediateStops((current) => current.map((item, itemIndex) => (
                              itemIndex === index ? { ...item, label: value } : item
                            )));
                          }}
                          returnKeyType="search"
                        />
                      </View>
                      <TouchableOpacity
                        onPress={() => removeIntermediateStop(index)}
                        className="ml-3 h-10 w-10 items-center justify-center rounded-full bg-[#fff7ed]"
                      >
                        <Ionicons name="close-circle" size={24} color="#c2410c" />
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}

                {intermediateStops.length < MAX_INTERMEDIATE_STOPS ? (
                  <TouchableOpacity
                    onPress={addIntermediateStopSlot}
                    className="mt-3 flex-row items-center justify-center rounded-[18px] border border-dashed border-[#cbd5e1] bg-white px-4 py-3"
                  >
                    <Ionicons name="add-circle" size={18} color={PRIMARY_BLUE} />
                    <Text className="ml-2 text-sm font-semibold" style={{ color: PRIMARY_BLUE }}>
                      Add stop +
                    </Text>
                  </TouchableOpacity>
                ) : null}

                <KeyboardAwareScrollView
                  bottomOffset={24}
                  className="mt-4 flex-1"
                  contentContainerStyle={{ paddingBottom: 32 }}
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator={false}
                  style={{ maxHeight: 520 }}
                >
                  {activeField === 'pickup' && pickupCoordinate ? (
                    <TouchableOpacity
                      onPress={async () => {
                        if (!pickupCoordinate) return;
                        await applyPickup(pickupCoordinate, pickupLabel);
                        setPickupQuery(pickupLabel.replace('Pickup: ', ''));
                        setSuggestions([]);
                      }}
                      className="mb-3 rounded-[22px] bg-white px-4 py-4"
                    >
                      <View className="flex-row items-start">
                        <Ionicons name="locate" size={24} color="#16a34a" />
                        <View className="ml-3 flex-1 pr-3">
                          <Text className="text-lg font-bold text-gray-900">Use current pickup</Text>
                          <Text className="mt-1 text-sm text-gray-500">{pickupLabel.replace('Pickup: ', '')}</Text>
                        </View>
                      </View>
                    </TouchableOpacity>
                  ) : null}

                  {isSearchingSuggestions ? (
                    <View className="rounded-[22px] bg-white px-4 py-5">
                      <ActivityIndicator size="small" color={PRIMARY_BLUE} />
                    </View>
                  ) : !suggestions.length && (
                    activeField === 'pickup'
                      ? pickupQuery
                      : activeField === 'destination'
                        ? destinationQuery
                        : String(intermediateStops[Number((/^stop-(\d+)$/.exec(String(activeField || '')) || [])[1] || -1)]?.label || '')
                  ).trim().length >= PLACE_SEARCH_MIN_CHARS ? (
                    <View className="rounded-[22px] bg-white px-4 py-5">
                      <Text className="text-base font-semibold text-gray-900">No supported places found</Text>
                      <Text className="mt-2 text-sm text-gray-500">
                        Try a street, suburb, landmark, or business name inside {SERVICE_AREA_LABEL}.
                      </Text>
                    </View>
                  ) : (
                    suggestions.map((suggestion) => (
                      <TouchableOpacity
                        key={suggestion.id}
                        onPress={() => handleSelectSuggestion(suggestion)}
                        className="mb-3 rounded-[22px] bg-white px-4 py-4"
                      >
                        <View className="flex-row items-start">
                          <Ionicons
                            name={activeField === 'pickup' ? 'ellipse-outline' : activeField === 'destination' ? 'location-outline' : 'flag-outline'}
                            size={24}
                            color={activeField === 'pickup' ? '#16a34a' : activeField === 'destination' ? '#6b7280' : '#d97706'}
                          />
                          <View className="ml-3 flex-1 pr-3">
                            <Text className="text-lg font-bold text-gray-900">{suggestion.title}</Text>
                            <Text className="mt-1 text-sm text-gray-500">{suggestion.subtitle}</Text>
                          </View>
                          <Text className="text-base text-gray-500">{suggestion.distanceKm.toFixed(1)} km</Text>
                        </View>
                      </TouchableOpacity>
                    ))
                  )}
                </KeyboardAwareScrollView>
              </View>
            </KeyboardAvoidingView>
          </SafeAreaView>
        </Modal>
      </View>
    </SafeAreaView>
  );
}
