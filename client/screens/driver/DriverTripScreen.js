import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Dimensions, Image, Modal, Platform, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../../auth/AuthProvider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';
import * as Location from 'expo-location';
import * as Speech from 'expo-speech';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  advanceDriverCurrentRideStop,
  cancelDriverCurrentRide,
  completeDriverCurrentRide,
  getDirectionsRoute,
  getDriverCurrentRide,
  markDriverCurrentRideArrived,
  resolveUploadedMediaUrl,
  sendRidePanicAlert,
  startDriverCurrentRide,
  verifyDriverRidePin,
  submitDriverPassengerRating,
  updateDriverLiveLocation,
} from '../../api';
import { PRIMARY_BLUE } from '../../constants/colors';
import { paymentMethodLabel } from '../../constants/payment';
import { getHeadingAlongRoute } from '../../lib/mapVehicleHeading';
import { DRIVER_CANCELLATION_REASONS } from '../../constants/cancellationReasons';
import { buildRatingReviewText, toggleRatingTag } from '../../constants/rideRatingTags';
import { showLocalRideNotification, clearRideRequestNotifications } from '../../notifications';
import { connectRealtime } from '../../realtime';
import {
  setDriverBackgroundLocationMode,
  startDriverBackgroundLocation,
} from '../../services/driverBackgroundLocation';
import { useRideCalls } from '../../calls/CallProvider';
import CallOptionsSheet from '../../calls/CallOptionsSheet';
import CancellationReasonModal from '../../components/ride/CancellationReasonModal';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import {
  DriverTripEmptyState,
  DriverTripLoadingState,
  DriverTripMapPanel,
  DriverTripReceiptView,
  DriverTripPreviewMap,
  DriverTripTopBar,
} from './components/DriverTripComponents';

const ROUTE_REFRESH_DISTANCE_METERS = 10;
const ROUTE_REFRESH_MIN_INTERVAL_MS = 1500;
const LOCATION_UPDATE_DISTANCE_METERS = 5;
const LOCATION_UPDATE_INTERVAL_MS = 3000;
const LOCATION_PUBLISH_TIMEOUT_MS = 8000;
const LOCATION_WATCHDOG_INTERVAL_MS = 10000;
const LOCATION_WATCHDOG_STALE_MS = 20000;
const LIVE_DIRECTIONS_CACHE_TTL_SECONDS = 0;
const AUTO_ARRIVAL_DISTANCE_METERS = 90;
const AUTO_ARRIVAL_STABLE_MS = 3500;
const TRIP_PANEL_MAX_HEIGHT = Math.round(Dimensions.get('window').height * 0.45);
const TRIP_STATUS_REFRESH_MS = 3000;
const PICKUP_WAIT_SECONDS = 5 * 60;
const DRIVER_VOICE_GUIDANCE_KEY = 'trust_express_driver_voice_guidance';
const FALLBACK_DRIVER_COORDINATE = { latitude: -20.1535, longitude: 28.5870 };
const DEFAULT_LAT_DELTA = 0.03;
const DEFAULT_LNG_DELTA = 0.03;
const DRIVER_FOLLOW_LAT_DELTA = 0.007;
const DRIVER_FOLLOW_LNG_DELTA = 0.007;
const SERVER_DRIVER_COORDINATE_FALLBACK_MS = Math.max(LOCATION_UPDATE_INTERVAL_MS * 2, 15000);
const SPEECH_MIN_INTERVAL_MS = 3500;
const SPEECH_STABILIZE_MS = 900;
const SPEECH_MIN_CHARS = 8;
const TRIP_DEBUG_PREFIX = '[DriverTrip]';

function toRadians(value) {
  return (value * Math.PI) / 180;
}

function normalizeCoordinate(value) {
  const latitude = Number(value?.latitude);
  const longitude = Number(value?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function normalizeCoordinates(values) {
  if (!Array.isArray(values)) return [];
  return values.map(normalizeCoordinate).filter(Boolean);
}

function areCoordinateListsClose(a, b, tolerance = 0.000001) {
  const first = normalizeCoordinates(a);
  const second = normalizeCoordinates(b);
  if (first.length !== second.length) return false;
  return first.every((coordinate, index) => (
    Math.abs(coordinate.latitude - second[index].latitude) <= tolerance &&
    Math.abs(coordinate.longitude - second[index].longitude) <= tolerance
  ));
}

function calculateDistanceKm(start, end) {
  const safeStart = normalizeCoordinate(start);
  const safeEnd = normalizeCoordinate(end);
  if (!safeStart || !safeEnd) return 0;
  const earthRadiusKm = 6371;
  const dLat = toRadians(safeEnd.latitude - safeStart.latitude);
  const dLng = toRadians(safeEnd.longitude - safeStart.longitude);
  const lat1 = toRadians(safeStart.latitude);
  const lat2 = toRadians(safeEnd.latitude);
  const a = (
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2)
  );
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

function toDegrees(value) {
  return (value * 180) / Math.PI;
}

function formatCountdown(totalSeconds) {
  const safeSeconds = Math.max(0, Number(totalSeconds || 0));
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatCurrency(value) {
  return `$${Number(value || 0).toFixed(2)}`;
}

function formatDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-ZW', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function parseTimestampMs(value) {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeInstructionForSpeech(value) {
  const text = String(value || '')
    .replace(/\bN\b/g, 'north')
    .replace(/\bS\b/g, 'south')
    .replace(/\bE\b/g, 'east')
    .replace(/\bW\b/g, 'west')
    .replace(/\bri\b/gi, 'right')
    .replace(/\blt\b/gi, 'left')
    .replace(/\brd\b/gi, 'road')
    .replace(/\bst\b/gi, 'street')
    .replace(/\bave\b/gi, 'avenue')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';

  // If the step text was truncated by upstream formatting, smooth common endings.
  if (/\bturn\s+ri$/i.test(text) || /\bkeep\s+ri$/i.test(text)) {
    return text.replace(/\bri$/i, 'right');
  }
  if (/\bturn\s+le$/i.test(text) || /\bkeep\s+le$/i.test(text)) {
    return text.replace(/\ble$/i, 'left');
  }
  if (/\b(turn|keep|head|continue)\s+[a-z]{1,2}$/i.test(text)) {
    return '';
  }

  return text;
}

function buildRegionFromCoordinates(coordinates) {
  const valid = normalizeCoordinates(coordinates);
  if (!valid.length) {
    return {
      latitude: FALLBACK_DRIVER_COORDINATE.latitude,
      longitude: FALLBACK_DRIVER_COORDINATE.longitude,
      latitudeDelta: DEFAULT_LAT_DELTA,
      longitudeDelta: DEFAULT_LNG_DELTA,
    };
  }
  const latitudes = valid.map((item) => item.latitude);
  const longitudes = valid.map((item) => item.longitude);

  return {
    latitude: (Math.min(...latitudes) + Math.max(...latitudes)) / 2,
    longitude: (Math.min(...longitudes) + Math.max(...longitudes)) / 2,
    latitudeDelta: Math.max((Math.max(...latitudes) - Math.min(...latitudes)) * 1.35, DEFAULT_LAT_DELTA),
    longitudeDelta: Math.max((Math.max(...longitudes) - Math.min(...longitudes)) * 1.35, DEFAULT_LNG_DELTA),
  };
}

function buildDriverFollowRegion(driverCoordinate, fallbackCoordinate) {
  const safeDriverCoordinate = normalizeCoordinate(driverCoordinate);
  const safeFallbackCoordinate = normalizeCoordinate(fallbackCoordinate) || FALLBACK_DRIVER_COORDINATE;
  const center = safeDriverCoordinate || safeFallbackCoordinate;

  return {
    latitude: center.latitude,
    longitude: center.longitude,
    latitudeDelta: DRIVER_FOLLOW_LAT_DELTA,
    longitudeDelta: DRIVER_FOLLOW_LNG_DELTA,
  };
}

function findNearestRouteIndex(routeCoordinates, coordinate) {
  const safeCoordinate = normalizeCoordinate(coordinate);
  const safeRouteCoordinates = normalizeCoordinates(routeCoordinates);
  if (!safeCoordinate || !safeRouteCoordinates.length) return -1;

  let nearestIndex = 0;
  let nearestDistance = Infinity;
  safeRouteCoordinates.forEach((routeCoordinate, index) => {
    const distanceMeters = calculateDistanceKm(routeCoordinate, safeCoordinate) * 1000;
    if (distanceMeters < nearestDistance) {
      nearestDistance = distanceMeters;
      nearestIndex = index;
    }
  });
  return nearestIndex;
}

function buildImmediateRouteCoordinates(currentRouteCoordinates, origin, destination) {
  const safeOrigin = normalizeCoordinate(origin);
  const safeDestination = normalizeCoordinate(destination);
  const safeRouteCoordinates = normalizeCoordinates(currentRouteCoordinates);
  if (!safeOrigin || !safeDestination) return [];
  if (safeRouteCoordinates.length < 2) return [safeOrigin, safeDestination];

  const nearestIndex = findNearestRouteIndex(safeRouteCoordinates, safeOrigin);
  const remainingRoute = nearestIndex >= 0
    ? safeRouteCoordinates.slice(Math.min(nearestIndex + 1, safeRouteCoordinates.length - 1))
    : [];
  const lastRemaining = remainingRoute[remainingRoute.length - 1];
  const shouldAppendDestination = !lastRemaining || calculateDistanceKm(lastRemaining, safeDestination) * 1000 > 5;

  return [
    safeOrigin,
    ...remainingRoute,
    ...(shouldAppendDestination ? [safeDestination] : []),
  ];
}

function nextRouteCoordinates(currentRouteCoordinates, origin, destination) {
  const next = buildImmediateRouteCoordinates(currentRouteCoordinates, origin, destination);
  return areCoordinateListsClose(currentRouteCoordinates, next) ? currentRouteCoordinates : next;
}

function getRoutePreviewCoordinates(routeCoordinates, driverCoordinate, targetCoordinate) {
  const safeDriverCoordinate = normalizeCoordinate(driverCoordinate);
  const safeTargetCoordinate = normalizeCoordinate(targetCoordinate);
  const safeRouteCoordinates = normalizeCoordinates(routeCoordinates);
  if (safeRouteCoordinates.length > 1) {
    return [safeDriverCoordinate, ...safeRouteCoordinates.slice(0, 18), safeTargetCoordinate].filter(Boolean);
  }
  return [safeDriverCoordinate, safeTargetCoordinate].filter(Boolean);
}

function toExternalNavigationLink(label, coordinate) {
  if (!coordinate) return '';
  const lat = Number(coordinate.latitude);
  const lng = Number(coordinate.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  const labelQuery = encodeURIComponent(label ? `${label} (${lat},${lng})` : `${lat},${lng}`);
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=17/${lat}/${lng}&query=${labelQuery}`;
}

function toExternalNavigationUrls(label, coordinate) {
  if (!coordinate) return [];
  const lat = Number(coordinate.latitude);
  const lng = Number(coordinate.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];

  const encodedLabel = encodeURIComponent(String(label || 'Destination'));
  const latLng = `${lat},${lng}`;

  if (Platform.OS === 'android') {
    return [
      `google.navigation:q=${latLng}&mode=d`,
      `https://www.google.com/maps/dir/?api=1&destination=${latLng}&travelmode=driving`,
      `geo:${latLng}?q=${latLng}(${encodedLabel})`,
    ];
  }

  return [
    `comgooglemaps://?daddr=${latLng}&directionsmode=driving`,
    `maps://?daddr=${lat},${lng}&dirflg=d`,
    `https://www.google.com/maps/dir/?api=1&destination=${latLng}&travelmode=driving`,
    `https://maps.apple.com/?daddr=${lat},${lng}&dirflg=d`,
  ];
}

async function fetchTripDirections(token, origin, destination) {
  if (!token || !origin || !destination) {
    console.log(TRIP_DEBUG_PREFIX, 'fetchTripDirections skipped', {
      hasToken: !!token,
      origin,
      destination,
    });
    return null;
  }

  console.log(TRIP_DEBUG_PREFIX, 'fetchTripDirections start', { origin, destination });
  const data = await getDirectionsRoute(token, {
    origin,
    destination,
    cacheTtlSeconds: LIVE_DIRECTIONS_CACHE_TTL_SECONDS,
  });
  const route = data?.route || {};
  console.log(TRIP_DEBUG_PREFIX, 'fetchTripDirections success', {
    coordinateCount: Array.isArray(route.coordinates) ? route.coordinates.length : 0,
    distanceMeters: Number(route.distanceMeters || 0),
    durationSeconds: Number(route.durationSeconds || 0),
    nextInstruction: route.nextInstruction || '',
  });

  return {
    coordinates: normalizeCoordinates(route.coordinates),
    distanceMeters: Number(route.distanceMeters || 0),
    durationSeconds: Number(route.durationSeconds || 0),
    nextInstruction: route.nextInstruction || '',
  };
}

export default function DriverTripScreen({ navigation, route }) {
  const insets = useSafeAreaInsets();
  const { getToken } = useAuth();
  const getTokenRef = useRef(getToken);
  const mapRef = useRef(null);
  const realtimeSocketRef = useRef(null);
  const lastRouteOriginRef = useRef(null);
  const lastRouteTargetRef = useRef(null);
  const lastRouteFetchedAtRef = useRef(0);
  const routeCoordinatesRef = useRef([]);
  const locationSubscriptionRef = useRef(null);
  const activeLocationRideIdRef = useRef(null);
  const routeRequestIdRef = useRef(0);
  const mapReadyRef = useRef(false);
  const availabilitySyncInFlightRef = useRef(false);
  const pendingAvailabilityCoordinateRef = useRef(null);
  const rideLoadInFlightRef = useRef(false);
  const hasAutoFocusedRef = useRef(false);
  const lastAutoFocusStageRef = useRef('');
  const lastSpokenInstructionRef = useRef('');
  const lastSpokenAtRef = useRef(0);
  const lastArrivalAnnouncementStageRef = useRef('');
  const lastPassengerConfirmedAtRef = useRef('');
  const lastPublishedCoordinateRef = useRef(null);
  const speechDebounceTimeoutRef = useRef(null);
  const autoArrivalTimerRef = useRef(null);
  const autoArrivalRideIdRef = useRef(null);
  const lastLocalLocationAtRef = useRef(0);
  const lastServerLocationAtRef = useRef(0);
  const initialRide = route?.params?.initialRide || null;
  const [ride, setRide] = useState(() => initialRide);
  const { startFreeCall, freeCallSupported } = useRideCalls();
  const [showCallOptions, setShowCallOptions] = useState(false);
  const [loading, setLoading] = useState(() => !initialRide);
  const [submitting, setSubmitting] = useState(false);
  const [cancellingRide, setCancellingRide] = useState(false);
  const [showCancelReasonModal, setShowCancelReasonModal] = useState(false);
  const [voiceGuidanceEnabled, setVoiceGuidanceEnabled] = useState(true);
  const [realtimeSignal, setRealtimeSignal] = useState(0);
  const [trackingRecoverySignal, setTrackingRecoverySignal] = useState(0);
  const [trackingWarning, setTrackingWarning] = useState('');
  const [routeCoordinates, setRouteCoordinates] = useState([]);
  const [routeDistanceMeters, setRouteDistanceMeters] = useState(0);
  const [routeDurationSeconds, setRouteDurationSeconds] = useState(0);
  const [nextInstruction, setNextInstruction] = useState('');
  const [liveDriverCoordinate, setLiveDriverCoordinate] = useState(null);
  const [mapRegion, setMapRegion] = useState(() => buildRegionFromCoordinates([FALLBACK_DRIVER_COORDINATE]));
  const [nowTick, setNowTick] = useState(Date.now());
  const [showPassengerRating, setShowPassengerRating] = useState(false);
  const [completedRideId, setCompletedRideId] = useState(null);
  const [completedRideSnapshot, setCompletedRideSnapshot] = useState(null);
  const [passengerRating, setPassengerRating] = useState(0);
  const [passengerReview, setPassengerReview] = useState('');
  const [selectedPassengerTags, setSelectedPassengerTags] = useState([]);
  const [submittingRating, setSubmittingRating] = useState(false);
  const [submittingPanicAlert, setSubmittingPanicAlert] = useState(false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const pinInputRef = useRef(null);
  const [verifyingPin, setVerifyingPin] = useState(false);

  useEffect(() => {
    routeCoordinatesRef.current = routeCoordinates;
  }, [routeCoordinates]);

  const exitPassengerRatingFlow = useCallback(() => {
    setShowPassengerRating(false);
    setCompletedRideId(null);
    setCompletedRideSnapshot(null);
    setPassengerRating(0);
    setPassengerReview('');
    setSelectedPassengerTags([]);

    const parentNavigator = navigation.getParent?.();
    if (parentNavigator) {
      parentNavigator.navigate('DriverHome', {
        screen: 'DriverHomeMain',
        params: {
          suppressTripAutoOpenUntil: Date.now() + 8000,
        },
      });
      return;
    }

    navigation.popToTop();
  }, [navigation]);

  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  useEffect(() => {
    const rideStatus = String(ride?.status || '').toLowerCase();
    const hasLiveTrip = Boolean(ride?.id)
      && !['completed', 'cancelled', 'canceled'].includes(rideStatus);
    if (!hasLiveTrip) return undefined;

    let active = true;
    const getCurrentToken = () => getTokenRef.current();

    const ensureFastBackgroundTracking = async () => {
      const switched = await setDriverBackgroundLocationMode('trip', getCurrentToken, {
        rideRequestId: ride?.id,
      });
      if (!active || switched) return;

      const started = await startDriverBackgroundLocation(getCurrentToken, { prompt: true });
      if (!active || !started) {
        if (active) {
          setTrackingWarning('Background location is unavailable. Allow location all the time so the passenger can track this trip.');
        }
        console.warn(TRIP_DEBUG_PREFIX, 'active trip background location unavailable', {
          rideId: ride?.id || null,
        });
        return;
      }
      await setDriverBackgroundLocationMode('trip', getCurrentToken, {
        rideRequestId: ride?.id,
      });
    };

    ensureFastBackgroundTracking().catch((error) => {
      console.log(TRIP_DEBUG_PREFIX, 'fast background location unavailable', {
        rideId: ride?.id || null,
        message: error?.message || 'unknown error',
      });
    });

    return () => {
      active = false;
      setDriverBackgroundLocationMode('idle', getCurrentToken).catch(() => {});
    };
  }, [ride?.id, ride?.status]);

  useEffect(() => {
    const nextRide = route?.params?.initialRide || null;
    if (!nextRide?.id) return;
    setRide((current) => (Number(current?.id || 0) === Number(nextRide.id || 0) ? current : nextRide));
    setLoading(false);
  }, [route?.params?.initialRide]);

  const stopDriverVoice = useCallback(() => {
    if (speechDebounceTimeoutRef.current) {
      clearTimeout(speechDebounceTimeoutRef.current);
      speechDebounceTimeoutRef.current = null;
    }
    lastSpokenInstructionRef.current = '';
    lastSpokenAtRef.current = 0;
    Speech.stop();
  }, []);

  useEffect(() => {
    let active = true;

    AsyncStorage.getItem(DRIVER_VOICE_GUIDANCE_KEY)
      .then((value) => {
        if (!active) return;
        setVoiceGuidanceEnabled(value !== 'false');
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;

    const loadRide = async () => {
      if (rideLoadInFlightRef.current) return;
      rideLoadInFlightRef.current = true;
      console.log(TRIP_DEBUG_PREFIX, 'loadRide start');
      try {
        const token = await getTokenRef.current();
        if (!token) throw new Error('Not signed in');
        const data = await getDriverCurrentRide(token, { suppressAuthErrorHandler: true });
        if (!active) return;
        console.log(TRIP_DEBUG_PREFIX, 'loadRide success', {
          rideId: data?.ride?.id || null,
          status: data?.ride?.status || null,
          stage: data?.ride?.stage || null,
          pickupCoordinate: data?.ride?.pickupCoordinate || null,
          dropoffCoordinate: data?.ride?.dropoffCoordinate || null,
          driverCoordinate: data?.ride?.driverCoordinate || null,
        });
        if (data?.ride || !showPassengerRating) {
          setRide(data?.ride || null);
        }
        const safeDriverCoordinate = normalizeCoordinate(data?.ride?.driverCoordinate);
        const hasRecentLocalLocation = (
          lastLocalLocationAtRef.current > 0 &&
          Date.now() - lastLocalLocationAtRef.current < SERVER_DRIVER_COORDINATE_FALLBACK_MS
        );
        if (safeDriverCoordinate && !hasRecentLocalLocation) {
          setLiveDriverCoordinate(safeDriverCoordinate);
        } else if (safeDriverCoordinate) {
          console.log(TRIP_DEBUG_PREFIX, 'skipping stale server driver coordinate because local GPS is fresh', {
            ageMs: Date.now() - lastLocalLocationAtRef.current,
            serverCoordinate: safeDriverCoordinate,
          });
        }
      } catch (error) {
        console.log(TRIP_DEBUG_PREFIX, 'loadRide failed', {
          message: error?.message || 'unknown error',
        });
        if (!active) return;
        setRide(null);
      } finally {
        rideLoadInFlightRef.current = false;
        console.log(TRIP_DEBUG_PREFIX, 'loadRide end');
        if (active) setLoading(false);
      }
    };

    loadRide();
    const interval = setInterval(loadRide, TRIP_STATUS_REFRESH_MS);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [realtimeSignal, showPassengerRating]);

  useEffect(() => {
    let active = true;
    let localSocket = null;

    const initRealtime = async () => {
      try {
        if (realtimeSocketRef.current) {
          console.log(TRIP_DEBUG_PREFIX, 'realtime init skipped: already connected');
          return;
        }
        const token = await getTokenRef.current();
        if (!active || !token) return;
        localSocket = connectRealtime(token);
        if (!localSocket) return;
        realtimeSocketRef.current = localSocket;
        console.log(TRIP_DEBUG_PREFIX, 'realtime connected');

        const handleRideUpdate = (payload = {}) => {
          if (!active) return;
          console.log(TRIP_DEBUG_PREFIX, 'realtime driver_ride:updated');
          if (payload?.trackingLocationStale === true) {
            setTrackingWarning('Your passenger cannot see your live location. Keep GPS on and restart tracking.');
            setTrackingRecoverySignal((current) => current + 1);
          }
          if (payload?.confirmedAt) {
            setRide((current) => (
              current && Number(current.id || 0) === Number(payload.rideRequestId || current.id || 0)
                ? { ...current, passengerConfirmedAt: payload.confirmedAt }
                : current
            ));
          }
          setRealtimeSignal((current) => current + 1);
        };

        localSocket.on('driver_ride:updated', handleRideUpdate);

        localSocket.__driverTripCleanup = () => {
          localSocket.off('driver_ride:updated', handleRideUpdate);
        };
      } catch (error) {
        console.log(TRIP_DEBUG_PREFIX, 'realtime setup failed', {
          message: error?.message || 'unknown error',
        });
        // Polling remains the fallback.
      }
    };

    initRealtime();

    return () => {
      active = false;
      localSocket?.__driverTripCleanup?.();
      if (realtimeSocketRef.current === localSocket) {
        realtimeSocketRef.current = null;
      }
      stopDriverVoice();
    };
  }, [stopDriverVoice]);

  useEffect(() => {
    const normalizedInstruction = normalizeInstructionForSpeech(nextInstruction);
    if (!voiceGuidanceEnabled) {
      stopDriverVoice();
      return undefined;
    }
    if (!normalizedInstruction || ride?.stage === 'waiting_for_customer') return undefined;
    if (normalizedInstruction.length < SPEECH_MIN_CHARS) return undefined;
    if (normalizedInstruction === lastSpokenInstructionRef.current) return undefined;

    if (speechDebounceTimeoutRef.current) {
      clearTimeout(speechDebounceTimeoutRef.current);
      speechDebounceTimeoutRef.current = null;
    }

    speechDebounceTimeoutRef.current = setTimeout(() => {
      const now = Date.now();
      if (now - lastSpokenAtRef.current < SPEECH_MIN_INTERVAL_MS) return;
      Speech.isSpeakingAsync()
        .then((isSpeaking) => {
          if (isSpeaking) return;
          lastSpokenInstructionRef.current = normalizedInstruction;
          lastSpokenAtRef.current = Date.now();
          Speech.speak(normalizedInstruction, {
            rate: 0.92,
            pitch: 1.0,
            language: 'en',
          });
        })
        .catch(() => {});
    }, SPEECH_STABILIZE_MS);

    return () => {
      if (speechDebounceTimeoutRef.current) {
        clearTimeout(speechDebounceTimeoutRef.current);
        speechDebounceTimeoutRef.current = null;
      }
    };
  }, [nextInstruction, ride?.stage, stopDriverVoice, voiceGuidanceEnabled]);

  useEffect(() => {
    if (!voiceGuidanceEnabled) return undefined;
    if (ride?.stage !== 'waiting_for_customer') return undefined;
    if (lastArrivalAnnouncementStageRef.current === ride.stage) return undefined;

    lastArrivalAnnouncementStageRef.current = ride.stage;
    Speech.stop();
    Speech.speak('You have arrived at the pickup point.', {
      rate: 0.95,
      pitch: 1.0,
      language: 'en',
    });

    return undefined;
  }, [ride?.stage, voiceGuidanceEnabled]);

  useEffect(() => {
    const confirmedAt = String(ride?.passengerConfirmedAt || '').trim();
    if (!confirmedAt || confirmedAt === lastPassengerConfirmedAtRef.current) return undefined;
    lastPassengerConfirmedAtRef.current = confirmedAt;

    showLocalRideNotification({
      title: 'Passenger is coming',
      body: 'Your passenger confirmed they are on their way to the pickup point.',
      data: { type: 'passenger_confirmed', rideRequestId: ride?.id || null },
    }).catch(() => {});

    if (voiceGuidanceEnabled) {
      Speech.speak('Your passenger confirmed they are coming to the pickup point.', {
        rate: 0.95,
        pitch: 1.0,
        language: 'en',
      });
    }

    return undefined;
  }, [ride?.id, ride?.passengerConfirmedAt, voiceGuidanceEnabled]);

  useEffect(() => {
    if (ride?.stage !== 'waiting_for_customer') return undefined;
    setNowTick(Date.now());
    const interval = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);

    return () => clearInterval(interval);
  }, [ride?.stage]);

  useEffect(() => {
    if (!ride) return undefined;
    let active = true;
    let locationStartInFlight = false;
    let watchdogInFlight = false;
    let retryTimer = null;

    const flushAvailabilityCoordinate = async () => {
      if (!active || availabilitySyncInFlightRef.current) return;
      const coordinate = pendingAvailabilityCoordinateRef.current;
      if (!coordinate) return;

      availabilitySyncInFlightRef.current = true;
      pendingAvailabilityCoordinateRef.current = null;
      try {
        const token = await withTimeout(
          getTokenRef.current(),
          LOCATION_PUBLISH_TIMEOUT_MS,
          'Location authentication timed out'
        );
        if (!token || !active) return;
        const result = await updateDriverLiveLocation(token, {
          latitude: coordinate.latitude,
          longitude: coordinate.longitude,
          accuracy: coordinate.accuracy ?? null,
          speed: coordinate.speed ?? null,
          heading: coordinate.heading ?? null,
          recordedAt: coordinate.recordedAt || Date.now(),
          sequence: coordinate.sequence || Math.floor(coordinate.recordedAt || Date.now()),
          rideRequestId: ride?.id || null,
        }, LOCATION_PUBLISH_TIMEOUT_MS);
        if (result?.isOnline === false) {
          throw new Error('Driver is no longer online');
        }
        lastServerLocationAtRef.current = Date.now();
        setTrackingWarning('');
      } catch (error) {
        console.log(TRIP_DEBUG_PREFIX, 'availability sync failed', {
          message: error?.message || 'unknown error',
        });
        // Keep the newest pending point so we retry after the in-flight request finishes.
        if (!pendingAvailabilityCoordinateRef.current) {
          pendingAvailabilityCoordinateRef.current = coordinate;
        }
        const lastServerUpdateAt = Number(lastServerLocationAtRef.current || 0);
        if (!lastServerUpdateAt || Date.now() - lastServerUpdateAt > LOCATION_WATCHDOG_STALE_MS) {
          setTrackingWarning('Live location is not reaching the passenger. Check GPS and your internet connection.');
        }
      } finally {
        availabilitySyncInFlightRef.current = false;
        if (active && pendingAvailabilityCoordinateRef.current) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void flushAvailabilityCoordinate();
          }, 1500);
        }
      }
    };

    const publishPosition = (position) => {
      if (!active || !position?.coords) return;
      const nextCoordinate = normalizeCoordinate({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
      });
      if (!nextCoordinate) return;
      nextCoordinate.accuracy = position.coords.accuracy ?? null;
      nextCoordinate.speed = position.coords.speed ?? null;
      nextCoordinate.heading = position.coords.heading ?? null;
      nextCoordinate.recordedAt = position.timestamp || Date.now();
      nextCoordinate.sequence = Math.floor(position.timestamp || Date.now());
      lastLocalLocationAtRef.current = Date.now();
      lastPublishedCoordinateRef.current = nextCoordinate;
      setLiveDriverCoordinate(nextCoordinate);
      pendingAvailabilityCoordinateRef.current = nextCoordinate;
      void flushAvailabilityCoordinate();
    };

    const requestFreshPosition = async () => {
      const position = await withTimeout(
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.BestForNavigation }),
        LOCATION_PUBLISH_TIMEOUT_MS,
        'Fresh GPS position timed out'
      );
      publishPosition(position);
    };

    const startLocationTracking = async ({ force = false } = {}) => {
      if (locationStartInFlight || !active) return;
      locationStartInFlight = true;
      try {
        if (!force && locationSubscriptionRef.current && activeLocationRideIdRef.current === ride?.id) {
          return;
        }
        const existing = locationSubscriptionRef.current;
        if (existing && typeof existing.remove === 'function') existing.remove();
        locationSubscriptionRef.current = null;
        activeLocationRideIdRef.current = null;

        const permission = await Location.getForegroundPermissionsAsync();
        if (permission.status !== 'granted') return;

        const subscription = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.BestForNavigation,
            timeInterval: LOCATION_UPDATE_INTERVAL_MS,
            distanceInterval: LOCATION_UPDATE_DISTANCE_METERS,
          },
          publishPosition
        );
        if (!active) {
          subscription?.remove?.();
          return;
        }
        locationSubscriptionRef.current = subscription;
        activeLocationRideIdRef.current = ride?.id || null;

        const lastKnown = await Location.getLastKnownPositionAsync({
          maxAge: 15000,
          requiredAccuracy: 200,
        }).catch(() => null);
        if (lastKnown) publishPosition(lastKnown);
        void requestFreshPosition().catch((error) => {
          console.log(TRIP_DEBUG_PREFIX, 'initial fresh location failed', {
            message: error?.message || 'unknown error',
          });
        });
      } catch (error) {
        console.log(TRIP_DEBUG_PREFIX, 'location tracking failed', {
          message: error?.message || 'unknown error',
        });
      } finally {
        locationStartInFlight = false;
      }
    };

    void startLocationTracking();

    const keepaliveInterval = setInterval(() => {
      if (!active) return;
      const coordinate = lastPublishedCoordinateRef.current;
      if (coordinate) {
        pendingAvailabilityCoordinateRef.current = coordinate;
        void flushAvailabilityCoordinate();
        return;
      }
      void requestFreshPosition().catch((error) => {
        console.log(TRIP_DEBUG_PREFIX, 'location keepalive failed', {
          message: error?.message || 'unknown error',
        });
      });
    }, LOCATION_WATCHDOG_INTERVAL_MS);

    const restartStaleTracking = async (reason) => {
      if (!active || watchdogInFlight) return;
      watchdogInFlight = true;
      try {
        console.warn(TRIP_DEBUG_PREFIX, 'location watchdog restarting', {
          rideId: ride?.id || null,
          reason,
          staleForMs: lastLocalLocationAtRef.current
            ? Date.now() - lastLocalLocationAtRef.current
            : null,
        });
        setTrackingWarning('Restarting live location so your passenger can track you.');
        await requestFreshPosition().catch(() => {});
        await startLocationTracking({ force: true });
      } finally {
        watchdogInFlight = false;
      }
    };

    const watchdogInterval = setInterval(() => {
      const lastUpdateAt = Number(lastLocalLocationAtRef.current || 0);
      if (lastUpdateAt > 0 && Date.now() - lastUpdateAt <= LOCATION_WATCHDOG_STALE_MS) return;
      void restartStaleTracking('gps_updates_stale');
    }, LOCATION_WATCHDOG_INTERVAL_MS);

    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void restartStaleTracking('app_resumed');
      }
    });

    return () => {
      active = false;
      clearInterval(watchdogInterval);
      clearInterval(keepaliveInterval);
      if (retryTimer) clearTimeout(retryTimer);
      appStateSubscription?.remove?.();
      if (locationSubscriptionRef.current) {
        locationSubscriptionRef.current.remove();
        locationSubscriptionRef.current = null;
      }
      activeLocationRideIdRef.current = null;
      availabilitySyncInFlightRef.current = false;
      pendingAvailabilityCoordinateRef.current = null;
    };
  }, [ride?.id, trackingRecoverySignal]);

  const handleRetryTracking = useCallback(() => {
    setTrackingWarning('Restarting live location…');
    setTrackingRecoverySignal((current) => current + 1);
  }, []);

  const pickupCoordinate = useMemo(
    () => normalizeCoordinate(ride?.pickupCoordinate),
    [ride?.pickupCoordinate?.latitude, ride?.pickupCoordinate?.longitude],
  );
  const dropoffCoordinate = useMemo(
    () => normalizeCoordinate(ride?.dropoffCoordinate),
    [ride?.dropoffCoordinate?.latitude, ride?.dropoffCoordinate?.longitude],
  );
  const currentTargetCoordinate = useMemo(
    () => normalizeCoordinate(ride?.currentTargetCoordinate),
    [ride?.currentTargetCoordinate?.latitude, ride?.currentTargetCoordinate?.longitude],
  );
  const intermediateStops = useMemo(
    () => (Array.isArray(ride?.intermediateStops) ? ride.intermediateStops : []),
    [ride?.intermediateStops],
  );
  const currentStopIndex = Number(ride?.currentStopIndex || 0);
  const remainingIntermediateStopsCount = Number(ride?.remainingIntermediateStopsCount || 0);
  const currentIntermediateStop = ride?.currentIntermediateStop || intermediateStops[currentStopIndex] || null;
  const resolvedLiveDriverCoordinate = useMemo(
    () => normalizeCoordinate(liveDriverCoordinate),
    [liveDriverCoordinate?.latitude, liveDriverCoordinate?.longitude],
  );
  const resolvedRideDriverCoordinate = useMemo(
    () => normalizeCoordinate(ride?.driverCoordinate),
    [ride?.driverCoordinate?.latitude, ride?.driverCoordinate?.longitude],
  );
  const driverCoordinate = useMemo(
    () => resolvedLiveDriverCoordinate || resolvedRideDriverCoordinate || pickupCoordinate || dropoffCoordinate,
    [resolvedLiveDriverCoordinate, resolvedRideDriverCoordinate, pickupCoordinate, dropoffCoordinate],
  );
  const passengerConfirmedPickup = Boolean(ride?.passengerConfirmedAt);
  const [tripPreviewRoute, setTripPreviewRoute] = useState([]);
  const tripPreviewKey = ride?.stage === 'waiting_for_customer' && pickupCoordinate && dropoffCoordinate
    ? [pickupCoordinate, ...intermediateStops.map((stop) => stop?.coordinate), dropoffCoordinate]
      .filter(Boolean)
      .map((point) => `${Number(point.latitude).toFixed(5)},${Number(point.longitude).toFixed(5)}`)
      .join('|')
    : '';

  useEffect(() => {
    if (!tripPreviewKey) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const token = await getTokenRef.current();
        if (!token || cancelled) return;
        const data = await getDirectionsRoute(token, {
          origin: pickupCoordinate,
          destination: dropoffCoordinate,
          waypoints: intermediateStops.map((stop) => stop?.coordinate).filter(Boolean),
          cacheTtlSeconds: 1800,
        });
        if (!cancelled) setTripPreviewRoute(normalizeCoordinates(data?.route?.coordinates));
      } catch {
        if (!cancelled) setTripPreviewRoute([]);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripPreviewKey]);
  const targetCoordinate = useMemo(
    () => (
      ride?.stage === 'on_trip' || (ride?.stage === 'waiting_for_customer' && passengerConfirmedPickup)
        ? currentTargetCoordinate || dropoffCoordinate
        : pickupCoordinate
    ),
    [currentTargetCoordinate, dropoffCoordinate, passengerConfirmedPickup, pickupCoordinate, ride?.stage],
  );
  const safeRouteCoordinates = useMemo(
    () => normalizeCoordinates(routeCoordinates),
    [routeCoordinates],
  );
  const vehicleHeadingDegrees = useMemo(
    () => getHeadingAlongRoute(safeRouteCoordinates, driverCoordinate, targetCoordinate) ?? 0,
    [driverCoordinate, safeRouteCoordinates, targetCoordinate],
  );

  useEffect(() => {
    if (!ride || ['completed', 'cancelled', 'expired'].includes(String(ride?.status || '').toLowerCase())) {
      stopDriverVoice();
      setRouteCoordinates([]);
      setRouteDistanceMeters(0);
      setRouteDurationSeconds(0);
      setNextInstruction('');
    }
  }, [ride, stopDriverVoice]);

  useEffect(() => {
    if (!driverCoordinate || !targetCoordinate) return undefined;

    const previousOrigin = lastRouteOriginRef.current;
    const previousTarget = lastRouteTargetRef.current;
    const movedDistanceMeters = previousOrigin
      ? calculateDistanceKm(previousOrigin, driverCoordinate) * 1000
      : Infinity;
    const targetChanged = previousTarget
      ? calculateDistanceKm(previousTarget, targetCoordinate) * 1000 >= 30
      : true;
    const routeAgeMs = Date.now() - lastRouteFetchedAtRef.current;

    if (
      !targetChanged &&
      routeCoordinatesRef.current.length > 0 &&
      movedDistanceMeters < ROUTE_REFRESH_DISTANCE_METERS &&
      routeAgeMs < ROUTE_REFRESH_MIN_INTERVAL_MS
    ) {
      setRouteCoordinates((current) => nextRouteCoordinates(current, driverCoordinate, targetCoordinate));
      return undefined;
    }

    let cancelled = false;
    const currentRequestId = routeRequestIdRef.current + 1;
    routeRequestIdRef.current = currentRequestId;
    lastRouteOriginRef.current = driverCoordinate;
    lastRouteTargetRef.current = targetCoordinate;
    lastRouteFetchedAtRef.current = Date.now();
    setRouteCoordinates((current) => nextRouteCoordinates(current, driverCoordinate, targetCoordinate));

    const loadDirections = async () => {
      try {
        const token = await getTokenRef.current();
        const route = await fetchTripDirections(token, driverCoordinate, targetCoordinate);
        if (cancelled || routeRequestIdRef.current !== currentRequestId) return;

        setRouteCoordinates(Array.isArray(route?.coordinates) && route.coordinates.length > 1
          ? normalizeCoordinates(route.coordinates)
          : [driverCoordinate, targetCoordinate].filter(Boolean));
        setRouteDistanceMeters(route?.distanceMeters || 0);
        setRouteDurationSeconds(route?.durationSeconds || 0);
        setNextInstruction(route?.nextInstruction || '');
        console.log(TRIP_DEBUG_PREFIX, 'route state updated', {
          routeCoordinateCount: Array.isArray(route?.coordinates) ? route.coordinates.length : 0,
          routeDistanceMeters: route?.distanceMeters || 0,
          routeDurationSeconds: route?.durationSeconds || 0,
        });
      } catch (error) {
        if (cancelled || routeRequestIdRef.current !== currentRequestId) return;
        console.log(TRIP_DEBUG_PREFIX, 'route fetch failed', {
          message: error?.message || 'unknown error',
          driverCoordinate,
          targetCoordinate,
        });
        setRouteCoordinates([driverCoordinate, targetCoordinate].filter(Boolean));
        setRouteDistanceMeters(Math.round(calculateDistanceKm(driverCoordinate, targetCoordinate) * 1000));
        setRouteDurationSeconds(0);
        setNextInstruction('');
      }
    };

    loadDirections();

    return () => {
      cancelled = true;
    };
  }, [driverCoordinate, ride?.stage, targetCoordinate]);

  useEffect(() => {
    const nextRegion = buildDriverFollowRegion(driverCoordinate, targetCoordinate);
    setMapRegion((current) => {
      const latChanged = Math.abs(Number(current?.latitude || 0) - Number(nextRegion.latitude || 0));
      const lngChanged = Math.abs(Number(current?.longitude || 0) - Number(nextRegion.longitude || 0));
      const latDeltaChanged = Math.abs(Number(current?.latitudeDelta || 0) - Number(nextRegion.latitudeDelta || 0));
      const lngDeltaChanged = Math.abs(Number(current?.longitudeDelta || 0) - Number(nextRegion.longitudeDelta || 0));

      if (
        latChanged < 0.00001 &&
        lngChanged < 0.00001 &&
        latDeltaChanged < 0.0001 &&
        lngDeltaChanged < 0.0001
      ) {
        return current;
      }

      return nextRegion;
    });
  }, [driverCoordinate, targetCoordinate]);

  useEffect(() => {
    const coordinatesToFit = getRoutePreviewCoordinates(routeCoordinates, driverCoordinate, targetCoordinate);

    if (!mapReadyRef.current || !mapRef.current || coordinatesToFit.length < 2) return;

    const focusStageKey = `${String(ride?.stage || '')}|${passengerConfirmedPickup ? 'confirmed' : 'waiting'}`;
    const stageChanged = lastAutoFocusStageRef.current !== focusStageKey;
    if (hasAutoFocusedRef.current && !stageChanged) return;

    const timeout = setTimeout(() => {
      try {
        console.log(TRIP_DEBUG_PREFIX, 'fitToCoordinates start', {
          coordinateCount: coordinatesToFit.length,
          stage: ride?.stage || null,
        });
        mapRef.current?.fitToCoordinates(coordinatesToFit, {
          edgePadding: {
            top: Math.max(insets.top + 88, 110),
            right: 36,
            bottom: Math.max(TRIP_PANEL_MAX_HEIGHT + 28, 220),
            left: 36,
          },
          animated: true,
        });
        hasAutoFocusedRef.current = true;
        lastAutoFocusStageRef.current = focusStageKey;
        console.log(TRIP_DEBUG_PREFIX, 'fitToCoordinates success');
      } catch {
        console.log(TRIP_DEBUG_PREFIX, 'fitToCoordinates failed');
        // Avoid hard-crashing the trip screen if the native map rejects a fit request.
      }
    }, 400);

    return () => clearTimeout(timeout);
  }, [insets.bottom, insets.top, passengerConfirmedPickup, ride?.stage, routeCoordinates.length, targetCoordinate]);

  // Live distance from current position to the active target so it updates every location tick.
  const distanceKmText = useMemo(() => {
    const kilometers = routeDistanceMeters > 0
      ? routeDistanceMeters / 1000
      : calculateDistanceKm(driverCoordinate, targetCoordinate);
    return `${Math.max(0, kilometers).toFixed(1)} km left`;
  }, [driverCoordinate, routeDistanceMeters, targetCoordinate]);

  const etaText = useMemo(() => {
    if (routeDurationSeconds > 0) {
      return `${Math.max(1, Math.round(routeDurationSeconds / 60))} min away`;
    }
    const fallbackMinutes = Math.max(1, Math.round(calculateDistanceKm(driverCoordinate, targetCoordinate) * 4));
    return `${fallbackMinutes} min away`;
  }, [driverCoordinate, routeDurationSeconds, targetCoordinate]);

  const pickupWaitRemainingSeconds = useMemo(() => {
    if (ride?.stage !== 'waiting_for_customer') return null;
    const arrivedAtMs = parseTimestampMs(ride?.arrivedAt);
    if (!arrivedAtMs) return PICKUP_WAIT_SECONDS;
    const elapsedSeconds = Math.floor((nowTick - arrivedAtMs) / 1000);
    return Math.max(0, PICKUP_WAIT_SECONDS - elapsedSeconds);
  }, [nowTick, ride?.arrivedAt, ride?.stage]);
  const pickupWaitCountdownText = pickupWaitRemainingSeconds === null ? '' : formatCountdown(pickupWaitRemainingSeconds);
  const pickupWaitExpired = pickupWaitRemainingSeconds === 0;

  const handleMarkArrived = useCallback(async () => {
    try {
      if (!ride?.id) return;
      setSubmitting(true);
      const token = await getTokenRef.current();
      if (!token) throw new Error('Not signed in');
      await markDriverCurrentRideArrived(token, ride.id, { suppressAuthErrorHandler: true });
      setRide((current) => (current ? { ...current, stage: 'waiting_for_customer', arrivedAt: new Date().toISOString() } : current));
      setRealtimeSignal((current) => current + 1);
      getDriverCurrentRide(token, { suppressAuthErrorHandler: true })
        .then((data) => {
          setRide(data?.ride || null);
        })
        .catch(() => {
          // Keep the action successful even if the follow-up refresh fails.
        });
    } catch (error) {
      Alert.alert('Arrive failed', error?.message || 'Could not update ride status.');
    } finally {
      setSubmitting(false);
    }
  }, [ride?.id]);

  useEffect(() => {
    if (autoArrivalTimerRef.current) {
      clearTimeout(autoArrivalTimerRef.current);
      autoArrivalTimerRef.current = null;
    }

    if (ride?.stage !== 'to_pickup') {
      autoArrivalRideIdRef.current = null;
      return undefined;
    }
    if (!ride?.id || !driverCoordinate || !pickupCoordinate || submitting) return undefined;
    if (autoArrivalRideIdRef.current === ride.id) return undefined;

    const distanceToPickupMeters = calculateDistanceKm(driverCoordinate, pickupCoordinate) * 1000;
    if (!Number.isFinite(distanceToPickupMeters) || distanceToPickupMeters > AUTO_ARRIVAL_DISTANCE_METERS) {
      return undefined;
    }

    autoArrivalTimerRef.current = setTimeout(() => {
      autoArrivalTimerRef.current = null;
      if (autoArrivalRideIdRef.current === ride.id) return;
      autoArrivalRideIdRef.current = ride.id;
      handleMarkArrived();
    }, AUTO_ARRIVAL_STABLE_MS);

    return () => {
      if (autoArrivalTimerRef.current) {
        clearTimeout(autoArrivalTimerRef.current);
        autoArrivalTimerRef.current = null;
      }
    };
  }, [driverCoordinate, handleMarkArrived, pickupCoordinate, ride?.id, ride?.stage, submitting]);

  const performStartRide = async () => {
    if (!ride?.id) return;
    setSubmitting(true);
    try {
      const token = await getTokenRef.current();
      if (!token) throw new Error('Not signed in');
      await startDriverCurrentRide(token, ride.id, { suppressAuthErrorHandler: true });
      setRide((current) => (current ? { ...current, stage: 'on_trip' } : current));
      setRealtimeSignal((current) => current + 1);
      getDriverCurrentRide(token, { suppressAuthErrorHandler: true })
        .then((data) => {
          setRide(data?.ride || null);
        })
        .catch(() => {
          // Keep the action successful even if the follow-up refresh fails.
        });
    } catch (error) {
      throw error;
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartRide = async () => {
    try {
      if (!ride?.id) return;
      if (ride?.safetyPinRequired && !ride?.safetyPinVerified) {
        setPinInput('');
        setShowPinModal(true);
        return;
      }
      await performStartRide();
    } catch (error) {
      Alert.alert('Start ride failed', error?.message || 'Could not start the ride.');
    }
  };

  const handleVerifyPinAndStart = async () => {
    const normalizedPin = String(pinInput || '').trim();
    if (!/^\d{4}$/.test(normalizedPin)) {
      Alert.alert('Enter PIN', 'Ask the passenger for their 4-digit safety PIN.');
      return;
    }

    try {
      setVerifyingPin(true);
      const token = await getTokenRef.current();
      if (!token || !ride?.id) throw new Error('Not signed in');
      await verifyDriverRidePin(token, ride.id, normalizedPin, { suppressAuthErrorHandler: true });
      setShowPinModal(false);
      setPinInput('');
      setRide((current) => current ? {
        ...current,
        safetyPinVerified: true,
        safetyPinVerifiedAt: new Date().toISOString(),
      } : current);
    } catch (error) {
      Alert.alert('PIN verification failed', error?.message || 'Could not verify the passenger PIN.');
      setRealtimeSignal((current) => current + 1);
      return;
    } finally {
      setVerifyingPin(false);
    }

    try {
      await performStartRide();
    } catch (error) {
      Alert.alert('Start ride failed', error?.message || 'Could not start the ride.');
    }
  };

  const handleCancelRide = useCallback(() => {
    if (!ride?.id || cancellingRide || submitting) return;
    setShowCancelReasonModal(true);
  }, [cancellingRide, ride?.id, submitting]);

  const handleConfirmCancelWithReason = useCallback(async (reasonLabel) => {
    if (!ride?.id || cancellingRide || submitting || !reasonLabel) return;
    setShowCancelReasonModal(false);
    try {
      setCancellingRide(true);
      const token = await getTokenRef.current();
      if (!token) throw new Error('Not signed in');
      await cancelDriverCurrentRide(token, ride.id, reasonLabel);
      stopDriverVoice();
      setRouteCoordinates([]);
      setRouteDistanceMeters(0);
      setRouteDurationSeconds(0);
      setNextInstruction('');
      setRide(null);
      setRealtimeSignal((current) => current + 1);
      clearRideRequestNotifications().catch(() => {});
      Alert.alert('Ride cancelled', 'The ride has been cancelled.');
      const parentNavigator = navigation.getParent?.();
      if (parentNavigator) {
        parentNavigator.navigate('DriverAccount', { screen: 'DriverIncomeStack' });
      } else {
        navigation.goBack();
      }
    } catch (error) {
      Alert.alert('Cancel ride failed', error?.message || 'Could not cancel this ride.');
    } finally {
      setCancellingRide(false);
    }
  }, [cancellingRide, navigation, ride?.id, stopDriverVoice, submitting]);

  const handleCompleteRide = async () => {
    try {
      if (!ride?.id) return;
      setSubmitting(true);
      const token = await getTokenRef.current();
      if (!token) throw new Error('Not signed in');
      await completeDriverCurrentRide(token, ride.id, {
        completedRoutePolyline: null,
      }, { suppressAuthErrorHandler: true });
      stopDriverVoice();
      setRouteCoordinates([]);
      setRouteDistanceMeters(0);
      setRouteDurationSeconds(0);
      setNextInstruction('');
      setCompletedRideSnapshot({
        ...ride,
        status: 'completed',
        completedAt: new Date().toISOString(),
        totalAmount: Number(ride.estimatedAmount || 0) + Number(ride.tipAmount || 0),
      });
      setCompletedRideId(ride.id);
      setRide(null);
      clearRideRequestNotifications().catch(() => {});
      setRealtimeSignal((current) => current + 1);
      setShowPassengerRating(true);
    } catch (error) {
      Alert.alert('Complete ride failed', error?.message || 'Could not complete the ride.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitPassengerRating = async () => {
    if (passengerRating < 1 || passengerRating > 5) {
      Alert.alert('Choose a rating', 'Select between 1 and 5 stars.');
      return;
    }
    try {
      setSubmittingRating(true);
      const token = await getTokenRef.current();
      if (!token || !completedRideId) throw new Error('Not signed in');
      await submitDriverPassengerRating(token, completedRideId, {
        rating: passengerRating,
        review: buildRatingReviewText(selectedPassengerTags, passengerReview) || undefined,
        feedbackTags: selectedPassengerTags,
      });
      exitPassengerRatingFlow();
    } catch (error) {
      Alert.alert('Rating failed', error?.message || 'Could not submit rating.');
    } finally {
      setSubmittingRating(false);
    }
  };

  const handleAdvanceStop = async () => {
    try {
      if (!ride?.id) return;
      setSubmitting(true);
      const token = await getTokenRef.current();
      if (!token) throw new Error('Not signed in');
      await advanceDriverCurrentRideStop(token, ride.id, { suppressAuthErrorHandler: true });
      setRealtimeSignal((current) => current + 1);
      const data = await getDriverCurrentRide(token, { suppressAuthErrorHandler: true });
      setRide(data?.ride || null);
    } catch (error) {
      Alert.alert('Advance stop failed', error?.message || 'Could not move to the next stop yet.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSkipPassengerRating = () => {
    exitPassengerRatingFlow();
  };

  const handleSendPanicAlert = async () => {
    Alert.alert(
      'Are you in danger?',
      'Tap Yes if you are in danger so admin can start emergency escalation and contact police or other responders.',
      [
        { text: 'No', style: 'cancel' },
        {
          text: 'Yes',
          style: 'destructive',
          onPress: async () => {
            try {
              if (!ride?.id) return;
              setSubmittingPanicAlert(true);
              const token = await getTokenRef.current();
              if (!token) throw new Error('Not signed in');
              const currentCoordinate = normalizeCoordinate(liveDriverCoordinate)
                || normalizeCoordinate(ride?.driverCoordinate)
                || null;
              await sendRidePanicAlert(token, ride.id, {
                alertStage: ride?.stage || null,
                message: 'Driver confirmed they are in danger and requested emergency escalation.',
                latitude: currentCoordinate?.latitude,
                longitude: currentCoordinate?.longitude,
              });
              await showLocalRideNotification({
                title: 'Panic alert sent',
                body: `Ride ${ride.publicId || ride.id} was sent to admin for urgent attention.`,
                data: { type: 'panic_alert', rideRequestId: ride.id },
              });
              Alert.alert('Alert sent', 'Admin has been notified about this ride.');
            } catch (error) {
              Alert.alert('Alert failed', error?.message || 'Could not send the panic alert.');
            } finally {
              setSubmittingPanicAlert(false);
            }
          },
        },
      ],
    );
  };

  const handleToggleVoiceGuidance = async () => {
    const nextValue = !voiceGuidanceEnabled;
    setVoiceGuidanceEnabled(nextValue);
    if (!nextValue) {
      Speech.stop();
    } else if (ride?.stage === 'waiting_for_customer') {
      Speech.speak('You have arrived at the pickup point.', {
        rate: 0.95,
        pitch: 1.0,
        language: 'en',
      });
    } else if (nextInstruction) {
      Speech.speak(normalizeInstructionForSpeech(nextInstruction), {
        rate: 0.95,
        pitch: 1.0,
        language: 'en',
      });
    }
    try {
      await AsyncStorage.setItem(DRIVER_VOICE_GUIDANCE_KEY, nextValue ? 'true' : 'false');
    } catch {
      // Keep the toggle working even if persistence fails.
    }
  };

  if (loading) {
    return <DriverTripLoadingState color={PRIMARY_BLUE} />;
  }

  const ratingRide = ride || completedRideSnapshot;

  if (showPassengerRating && completedRideId && ratingRide) {
    const fareAmount = Number(ratingRide.estimatedAmount || 0);
    const passengerFareAmount = Number(ratingRide.finalEstimatedAmount || ratingRide.estimatedAmount || 0);
    const discountAmount = Number(ratingRide.discountAmount || 0);
    const driverReimbursementAmount = Number(ratingRide.driverReimbursementAmount || 0);
    const tipAmount = Number(ratingRide.tipAmount || 0);
    const totalAmount = Number(ratingRide.totalAmount || (fareAmount + tipAmount));
    return (
      <DriverTripReceiptView
        insets={insets}
        ratingRide={ratingRide}
        fareAmount={fareAmount}
        passengerFareAmount={passengerFareAmount}
        discountAmount={discountAmount}
        driverReimbursementAmount={driverReimbursementAmount}
        discountCode={ratingRide.discountCode || null}
        tipAmount={tipAmount}
        totalAmount={totalAmount}
        passengerRating={passengerRating}
        passengerReview={passengerReview}
        selectedRatingTags={selectedPassengerTags}
        submittingRating={submittingRating}
        onSetPassengerRating={setPassengerRating}
        onSetPassengerReview={setPassengerReview}
        onTogglePassengerTag={(tag) => setSelectedPassengerTags((current) => toggleRatingTag(current, tag))}
        onSubmit={handleSubmitPassengerRating}
        onSkip={handleSkipPassengerRating}
        formatCurrency={formatCurrency}
        formatDateTime={formatDateTime}
      />
    );
  }

  if (!ride) {
    return <DriverTripEmptyState onBack={() => navigation.goBack()} />;
  }

  const destinationForMaps = ride.stage === 'on_trip'
    || (ride.stage === 'waiting_for_customer' && passengerConfirmedPickup)
    ? (currentTargetCoordinate || dropoffCoordinate)
    : pickupCoordinate;
  const destinationLabelForMaps = ride.stage === 'on_trip'
    || (ride.stage === 'waiting_for_customer' && passengerConfirmedPickup)
    ? (ride.currentTargetLabel || ride.dropoffLabel)
    : ride.pickupLabel;
  let passengerProfileImageUrl = null;
  try {
    passengerProfileImageUrl = resolveUploadedMediaUrl(ride.passengerProfileImageUrl);
  } catch (error) {
    console.log(TRIP_DEBUG_PREFIX, 'resolveUploadedMediaUrl failed', {
      message: error?.message || 'unknown error',
      rawValue: ride?.passengerProfileImageUrl,
    });
  }
  const isWaitingAtPickup = ride.stage === 'waiting_for_customer';
  const stageTitle = ride.stage === 'on_trip' ? 'Drive' : isWaitingAtPickup ? (passengerConfirmedPickup ? 'Ready to start' : 'Pickup wait') : 'To pickup';
  const targetLabel = ride.stage === 'on_trip' || (isWaitingAtPickup && passengerConfirmedPickup)
    ? (ride.currentTargetLabel || currentIntermediateStop?.label || ride.dropoffLabel)
    : ride.pickupLabel;
  const primaryMetric = isWaitingAtPickup ? pickupWaitCountdownText : etaText;
  const secondaryMetric = isWaitingAtPickup
    ? pickupWaitExpired
      ? 'Wait time ended'
      : 'Passenger pickup timer'
    : distanceKmText;
  const guidanceText = normalizeInstructionForSpeech(nextInstruction) || (ride.stage === 'on_trip'
    || (isWaitingAtPickup && passengerConfirmedPickup)
    ? `Continue toward ${ride.currentTargetLabel || currentIntermediateStop?.label || ride.dropoffLabel || 'the next stop'}`
    : `Continue toward ${ride.pickupLabel || 'the pickup point'}`);
  const passengerConfirmationText = ride.passengerConfirmedAt
    ? 'Passenger confirmed they are coming to the pickup point.'
    : '';
  const safetyPinReminderText = ride?.safetyPinRequired && !ride?.safetyPinVerified
    ? ride?.safetyPinLocked
      ? 'Too many incorrect PIN attempts. Confirm the passenger before starting.'
      : 'Ask the passenger for their 4-digit night safety PIN before starting.'
    : '';
  const startRideLabel = ride?.safetyPinRequired && !ride?.safetyPinVerified
    ? (ride?.safetyPinLocked ? 'PIN locked' : 'Enter passenger PIN')
    : 'Start Ride';
  const stopTimeline = [
    ride.pickupLabel,
    ...intermediateStops.map((stop) => stop?.label).filter(Boolean),
    ride.dropoffLabel,
  ].filter(Boolean);
  const stopActionLabel = currentIntermediateStop ? `Reached ${currentIntermediateStop.label}` : 'Reached stop';

  const handleOpenExternalNavigation = async () => {
    try {
      const fallbackLink = toExternalNavigationLink(destinationLabelForMaps, destinationForMaps);
      const candidateUrls = toExternalNavigationUrls(destinationLabelForMaps, destinationForMaps);
      if (!fallbackLink || !candidateUrls.length) {
        Alert.alert('Navigation unavailable', 'Could not open navigation for this trip.');
        return;
      }

      for (const url of candidateUrls) {
        const supported = await Linking.canOpenURL(url);
        if (supported) {
          await Linking.openURL(url);
          return;
        }
      }

      await Linking.openURL(fallbackLink);
    } catch {
      Alert.alert('Navigation unavailable', 'Could not open a navigation app right now.');
    }
  };

  const hasPassengerPhone = Boolean(String(ride?.passengerPhone || '').trim());
  const canCallPassenger = freeCallSupported || hasPassengerPhone;

  const handleCallPassenger = () => {
    setShowCallOptions(true);
  };

  const handleFreeCallPassenger = () => {
    startFreeCall({
      rideRequestId: ride?.id,
      peerName: ride?.passengerName || 'Your passenger',
      peerImageUrl: passengerProfileImageUrl || null,
    });
  };

  const handleRegularCallPassenger = async () => {
    const phone = String(ride?.passengerPhone || '').trim();
    if (!phone) {
      Alert.alert('Call unavailable', 'No passenger phone number is available for this ride.');
      return;
    }

    const phoneUrl = `tel:${phone.replace(/[^\d+]/g, '')}`;
    try {
      const supported = await Linking.canOpenURL(phoneUrl);
      if (!supported) {
        Alert.alert('Call unavailable', 'Your device could not open the phone dialer.');
        return;
      }
      await Linking.openURL(phoneUrl);
    } catch {
      Alert.alert('Call unavailable', 'Could not open the phone dialer right now.');
    }
  };

  return (
    <>
    <DriverTripMapPanel
      mapRef={mapRef}
      mapRegion={mapRegion}
      onMapReady={() => {
        mapReadyRef.current = true;
        console.log(TRIP_DEBUG_PREFIX, 'map ready');
      }}
      driverCoordinate={driverCoordinate}
      pickupCoordinate={pickupCoordinate}
      dropoffCoordinate={dropoffCoordinate}
      intermediateStops={intermediateStops}
      currentStopIndex={currentStopIndex}
      safeRouteCoordinates={safeRouteCoordinates}
      vehicleHeadingDegrees={vehicleHeadingDegrees}
      primaryBlue={PRIMARY_BLUE}
      insets={insets}
      targetLabel={targetLabel}
      voiceGuidanceEnabled={voiceGuidanceEnabled}
      onToggleVoiceGuidance={handleToggleVoiceGuidance}
      showCallPassenger={canCallPassenger}
      onCallPassenger={handleCallPassenger}
      onSendPanicAlert={handleSendPanicAlert}
      onOpenChat={() => navigation.navigate('RideChat', {
        rideRequestId: ride.id,
        role: 'driver',
        chatTitle: ride.passengerName || 'Passenger chat',
      })}
      onOpenExternalNavigation={handleOpenExternalNavigation}
      tripPanelMaxHeight={TRIP_PANEL_MAX_HEIGHT}
      onCenterDriver={() => {
        if (!mapRef.current || !driverCoordinate) return;
        mapRef.current.animateCamera?.({ center: driverCoordinate, zoom: 17 }, { duration: 450 });
      }}
      stageTitle={stageTitle}
      primaryMetric={primaryMetric}
      secondaryMetric={secondaryMetric}
      fareText={formatCurrency(ride.estimatedAmount)}
      passengerProfileImageUrl={passengerProfileImageUrl}
      passengerName={ride.passengerName}
      passengerSubtitle={paymentMethodLabel(ride.paymentMethod)}
      passengerConfirmationText={passengerConfirmationText}
      safetyPinReminderText={safetyPinReminderText}
      stopTimeline={stopTimeline}
      remainingIntermediateStopsCount={remainingIntermediateStopsCount}
      guidanceText={guidanceText}
      trackingWarning={trackingWarning}
      onRetryTracking={handleRetryTracking}
      showGuidance={Boolean(
        (ride.stage === 'on_trip' || ride.stage === 'to_pickup') && nextInstruction
      )}
      showMarkArrived={ride.stage === 'to_pickup'}
      showStartRide={ride.stage === 'waiting_for_customer'}
      startRideLabel={startRideLabel}
      startRideDisabled={Boolean(ride?.safetyPinLocked)}
      showAdvanceStop={ride.stage === 'on_trip' && Boolean(currentIntermediateStop)}
      advanceStopLabel={stopActionLabel}
      showCompleteRide={ride.stage === 'on_trip' && !currentIntermediateStop}
      showCancelRide={ride.stage === 'waiting_for_customer' || ride.stage === 'on_trip'}
      submitting={submitting}
      cancellingRide={cancellingRide}
      onMarkArrived={handleMarkArrived}
      onStartRide={handleStartRide}
      onAdvanceStop={handleAdvanceStop}
      onCompleteRide={handleCompleteRide}
      onCancelRide={handleCancelRide}
      submittingPanicAlert={submittingPanicAlert}
    />

    {ride.stage === 'waiting_for_customer' ? (
      <View className="absolute inset-0 bg-white" style={{ paddingTop: insets.top + 8 }}>
        <DriverTripTopBar
          className="mx-4 bg-[#f3f4f6]"
          roundedClassName="rounded-[10px]"
          buttonRoundedClassName="rounded-[10px]"
          targetLabel={targetLabel}
          voiceGuidanceEnabled={voiceGuidanceEnabled}
          onToggleVoiceGuidance={handleToggleVoiceGuidance}
          showCallPassenger={canCallPassenger}
          onCallPassenger={handleCallPassenger}
          onSendPanicAlert={handleSendPanicAlert}
          submittingPanicAlert={submittingPanicAlert}
          onOpenChat={() => navigation.navigate('RideChat', {
            rideRequestId: ride.id,
            role: 'driver',
            chatTitle: ride.passengerName || 'Passenger chat',
          })}
          onOpenExternalNavigation={handleOpenExternalNavigation}
        />
        <View className="mx-4 mt-3">
          <DriverTripPreviewMap
            height={220}
            pickupCoordinate={pickupCoordinate}
            dropoffCoordinate={dropoffCoordinate}
            intermediateStops={intermediateStops}
            routeCoordinates={tripPreviewRoute}
          />
        </View>

        <KeyboardAvoidingView behavior="padding" className="flex-1">
          <ScrollView
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 16 }}
          >
            {ride?.safetyPinRequired && !ride?.safetyPinVerified ? (
              <>
                <Text className="mt-5 text-center text-sm text-gray-500">
                  {ride?.safetyPinLocked
                    ? 'Too many wrong PIN attempts. Confirm the passenger before starting.'
                    : 'Type the safety PIN your passenger gives you'}
                </Text>
                <TouchableOpacity
                  activeOpacity={1}
                  onPress={() => pinInputRef.current?.focus()}
                  disabled={Boolean(ride?.safetyPinLocked)}
                  className="mt-4 flex-row"
                >
                  {[0, 1, 2, 3].map((index) => {
                    const isActive = index === pinInput.length && !verifyingPin && !ride?.safetyPinLocked;
                    return (
                      <View
                        key={index}
                        className="h-16 flex-1 items-center justify-center rounded-[10px] bg-[#f3f4f6]"
                        style={{
                          marginLeft: index ? 10 : 0,
                          borderWidth: 2,
                          borderColor: isActive ? PRIMARY_BLUE : 'transparent',
                        }}
                      >
                        <Text className="text-3xl font-extrabold text-gray-900">{pinInput[index] || ''}</Text>
                      </View>
                    );
                  })}
                </TouchableOpacity>
                <TextInput
                  ref={pinInputRef}
                  value={pinInput}
                  onChangeText={(value) => setPinInput(String(value || '').replace(/\D/g, '').slice(0, 4))}
                  keyboardType="number-pad"
                  maxLength={4}
                  editable={!verifyingPin && !ride?.safetyPinLocked}
                  caretHidden
                  style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
                />
              </>
            ) : null}

            <View className="mt-5 flex-row">
              <TouchableOpacity
                onPress={handleCancelRide}
                disabled={submitting || cancellingRide}
                className="mr-2 h-14 flex-1 items-center justify-center rounded-[10px] border border-red-200 bg-red-50"
                style={{ opacity: submitting || cancellingRide ? 0.7 : 1 }}
              >
                {cancellingRide ? (
                  <ActivityIndicator size="small" color="#dc2626" />
                ) : (
                  <Text className="text-base font-bold text-red-600">Cancel Ride</Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity
                onPress={ride?.safetyPinRequired && !ride?.safetyPinVerified ? handleVerifyPinAndStart : handleStartRide}
                disabled={
                  submitting
                  || verifyingPin
                  || Boolean(ride?.safetyPinLocked)
                  || (ride?.safetyPinRequired && !ride?.safetyPinVerified && pinInput.length !== 4)
                }
                className="ml-2 h-14 flex-1 items-center justify-center rounded-[10px]"
                style={{
                  backgroundColor: PRIMARY_BLUE,
                  opacity: submitting
                    || verifyingPin
                    || ride?.safetyPinLocked
                    || (ride?.safetyPinRequired && !ride?.safetyPinVerified && pinInput.length !== 4)
                    ? 0.5
                    : 1,
                }}
              >
                {submitting || verifyingPin ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text className="text-base font-extrabold text-white">Start Ride</Text>
                )}
              </TouchableOpacity>
            </View>

            <View className="mt-6 flex-row items-center">
              <View
                className="items-center justify-center overflow-hidden rounded-full bg-[#eef4ff]"
                style={{ width: 48, height: 48 }}
              >
                {passengerProfileImageUrl ? (
                  <Image source={{ uri: passengerProfileImageUrl }} style={{ width: 48, height: 48 }} />
                ) : (
                  <Ionicons name="person" size={22} color={PRIMARY_BLUE} />
                )}
              </View>
              <View className="ml-3 min-w-0 flex-1">
                <Text className="text-base font-bold text-gray-900" numberOfLines={1}>
                  {ride.passengerName || 'Passenger'}
                </Text>
                <Text className="mt-0.5 text-xs text-gray-500" numberOfLines={1}>
                  {ride.passengerConfirmedAt ? 'Coming to the car' : 'Waiting at pickup'}
                </Text>
              </View>
            </View>

            <View className="mt-6 flex-row items-center justify-between">
              <Text className="text-sm text-gray-500">Fare</Text>
              <Text className="text-lg font-bold text-gray-900">{formatCurrency(ride.estimatedAmount)}</Text>
            </View>
            <View className="mt-2 flex-row items-center justify-between">
              <Text className="text-sm text-gray-500">Payment</Text>
              <Text className="text-sm font-semibold text-gray-900">{paymentMethodLabel(ride.paymentMethod)}</Text>
            </View>

            <View className="mt-5">
              {stopTimeline.map((label, index) => {
                const isPickup = index === 0;
                const isDropoff = index === stopTimeline.length - 1;
                return (
                  <View key={`driver-start-${label}-${index}`} className={index ? 'mt-4' : ''}>
                    <Text
                      className="text-xs font-bold uppercase"
                      style={{ color: isPickup ? '#dc2626' : '#9ca3af' }}
                    >
                      {isPickup ? 'Pick up' : isDropoff ? 'Drop-off' : `Stop ${index}`}
                    </Text>
                    <View className="mt-1.5 flex-row items-start">
                      <View
                        className="mr-3 mt-1.5 h-2.5 w-2.5 rounded-full"
                        style={{ backgroundColor: isPickup ? '#111827' : isDropoff ? '#dc2626' : '#f59e0b' }}
                      />
                      <Text className="flex-1 text-sm font-semibold text-gray-900">{label}</Text>
                    </View>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    ) : null}

    <Modal
      visible={showPinModal}
      transparent
      animationType="slide"
      onRequestClose={() => {
        if (!verifyingPin) setShowPinModal(false);
      }}
    >
      <KeyboardAvoidingView
        behavior="padding"
        className="flex-1"
        keyboardVerticalOffset={Platform.OS === 'ios' ? 24 : 0}
      >
        <View className="flex-1 justify-end bg-black/30">
          <TouchableOpacity
            className="flex-1"
            activeOpacity={1}
            onPress={() => {
              if (!verifyingPin) setShowPinModal(false);
            }}
          />
          <View
            className="rounded-t-[28px] bg-white px-5 pt-5"
            style={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
          >
            <Text className="text-center text-lg font-extrabold text-gray-900">Start ride</Text>
            <Text className="mt-2 text-center text-sm text-gray-500">
              Type the safety PIN your passenger gives you
            </Text>

            <TouchableOpacity
              activeOpacity={1}
              onPress={() => pinInputRef.current?.focus()}
              className="mt-5 flex-row"
            >
              {[0, 1, 2, 3].map((index) => {
                const isActive = index === pinInput.length && !verifyingPin;
                return (
                  <View
                    key={index}
                    className="h-16 flex-1 items-center justify-center rounded-[16px] bg-[#f3f4f6]"
                    style={{
                      marginLeft: index ? 10 : 0,
                      borderWidth: 2,
                      borderColor: isActive ? PRIMARY_BLUE : 'transparent',
                    }}
                  >
                    <Text className="text-3xl font-extrabold text-gray-900">{pinInput[index] || ''}</Text>
                  </View>
                );
              })}
            </TouchableOpacity>
            <TextInput
              ref={pinInputRef}
              value={pinInput}
              onChangeText={(value) => setPinInput(String(value || '').replace(/\D/g, '').slice(0, 4))}
              keyboardType="number-pad"
              maxLength={4}
              editable={!verifyingPin}
              autoFocus
              caretHidden
              style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
            />

            <TouchableOpacity
              onPress={handleVerifyPinAndStart}
              disabled={verifyingPin || pinInput.length !== 4}
              className="mt-5 h-14 flex-row items-center justify-center rounded-full"
              style={{ backgroundColor: PRIMARY_BLUE, opacity: verifyingPin || pinInput.length !== 4 ? 0.5 : 1 }}
            >
              {verifyingPin ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <>
                  <Ionicons name="navigate" size={18} color="#fff" />
                  <Text className="ml-2 text-base font-bold text-white">Start ride</Text>
                </>
              )}
            </TouchableOpacity>

            <View className="mt-4 flex-row items-center">
              <View className="min-w-0 flex-1 pr-3">
                <Text className="text-xs font-bold uppercase text-[#dc2626]">Pick up</Text>
                <View className="mt-1.5 flex-row items-center">
                  <View className="mr-2 h-2 w-2 rounded-full bg-gray-900" />
                  <Text className="flex-1 text-sm text-gray-900" numberOfLines={1}>
                    {ride?.pickupLabel || 'Pickup point'}
                  </Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={() => {
                  setShowPinModal(false);
                  navigation.navigate('RideChat', {
                    rideRequestId: ride.id,
                    role: 'driver',
                    chatTitle: ride.passengerName || 'Passenger chat',
                  });
                }}
                className="h-11 w-11 items-center justify-center rounded-full bg-[#f3f4f6]"
              >
                <Ionicons name="chatbubble-ellipses" size={20} color="#111827" />
              </TouchableOpacity>
              {canCallPassenger ? (
                <TouchableOpacity
                  onPress={handleCallPassenger}
                  className="ml-2 h-11 w-11 items-center justify-center rounded-full bg-[#fee2e2]"
                >
                  <Ionicons name="call" size={20} color="#dc2626" />
                </TouchableOpacity>
              ) : null}
            </View>

            <TouchableOpacity
              onPress={() => setShowPinModal(false)}
              disabled={verifyingPin}
              className="mt-5 h-12 items-center justify-center rounded-full border border-[#fca5a5]"
            >
              <Text className="text-base font-bold text-[#dc2626]">Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
    <CancellationReasonModal
      visible={showCancelReasonModal}
      reasons={DRIVER_CANCELLATION_REASONS}
      onClose={() => setShowCancelReasonModal(false)}
      onSubmit={handleConfirmCancelWithReason}
      submitting={cancellingRide}
      subtitle="The passenger will be notified."
      keepLabel="Keep ride"
    />
    <CallOptionsSheet
      visible={showCallOptions}
      onClose={() => setShowCallOptions(false)}
      peerLabel="passenger"
      freeCallSupported={freeCallSupported}
      regularCallAvailable={hasPassengerPhone}
      onFreeCall={handleFreeCallPassenger}
      onRegularCall={handleRegularCallPassenger}
    />
    </>
  );
}
