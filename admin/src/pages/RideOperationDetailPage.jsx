import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import axios from 'axios'
import BASE_URL from '../context/Api'
import { useAuth } from '../authcontext/AuthContext'
import GeoPlotMap from '../components/GeoPlotMap'

const LIVE_TRACK_REFRESH_MS = 5000

function DetailField({ label, value }) {
  return (
    <div className="border border-slate-200 bg-slate-50 px-3 py-3">
      <p className="text-[11px] uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-sm font-medium text-slate-800">{value || '-'}</p>
    </div>
  )
}

function formatDateTime(value) {
  if (!value) return '-'
  return new Date(value).toLocaleString()
}

function formatRating(value, review) {
  if (value === null || value === undefined) return '-'
  const ratingText = `${Number(value).toFixed(1)} / 5`
  return review ? `${ratingText} - ${review}` : ratingText
}

function formatTagList(tags) {
  return Array.isArray(tags) && tags.length ? tags.join(', ') : '-'
}

function formatDriverResponseStatus(status, { isAdminDispatch = false } = {}) {
  const normalized = String(status || '').trim().toLowerCase()
  if (normalized === 'selected') return isAdminDispatch ? 'Assigned' : 'Selected by passenger'
  if (normalized === 'accepted') return 'Accepted'
  if (normalized === 'declined') return 'Declined'
  if (normalized === 'expired') return 'Expired'
  return 'Pending / offered'
}

function driverResponseBadgeClass(status) {
  const normalized = String(status || '').trim().toLowerCase()
  if (normalized === 'selected') return 'bg-emerald-50 text-emerald-700 ring-emerald-200'
  if (normalized === 'accepted') return 'bg-indigo-50 text-indigo-700 ring-indigo-200'
  if (normalized === 'declined' || normalized === 'expired') return 'bg-slate-100 text-slate-600 ring-slate-200'
  return 'bg-amber-50 text-amber-700 ring-amber-200'
}

function coalesceNumber(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined) {
      return Number(value)
    }
  }
  return 0
}

function distanceKm(a, b) {
  if (!a || !b) return Infinity
  const earthRadiusKm = 6371
  const toRadians = (value) => (Number(value) * Math.PI) / 180
  const dLat = toRadians(Number(b.lat) - Number(a.lat))
  const dLng = toRadians(Number(b.lng) - Number(a.lng))
  const lat1 = toRadians(a.lat)
  const lat2 = toRadians(b.lat)
  const x = (
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2)
  )
  const y = 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x))
  return earthRadiusKm * y
}

function decodePolylineWithPrecision(encoded, precision = 5) {
  if (!encoded) return []
  let index = 0
  let latitude = 0
  let longitude = 0
  const coordinates = []
  const factor = Math.pow(10, precision)

  while (index < encoded.length) {
    let shift = 0
    let result = 0
    let byte = null

    do {
      byte = encoded.charCodeAt(index++) - 63
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20)

    const deltaLat = (result & 1) ? ~(result >> 1) : (result >> 1)
    latitude += deltaLat

    shift = 0
    result = 0

    do {
      byte = encoded.charCodeAt(index++) - 63
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20)

    const deltaLng = (result & 1) ? ~(result >> 1) : (result >> 1)
    longitude += deltaLng

    coordinates.push({
      lat: latitude / factor,
      lng: longitude / factor,
    })
  }

  return coordinates
}

function decodePolyline(encoded, pickupPoint, dropoffPoint) {
  const decoded5 = decodePolylineWithPrecision(encoded, 5)
  const decoded6 = decodePolylineWithPrecision(encoded, 6)
  if (!pickupPoint || !dropoffPoint) {
    return decoded5.length >= 2 ? decoded5 : decoded6
  }
  const score = (points) => {
    if (!Array.isArray(points) || points.length < 2) return Infinity
    const start = points[0]
    const end = points[points.length - 1]
    return distanceKm(start, pickupPoint) + distanceKm(end, dropoffPoint)
  }
  return score(decoded6) < score(decoded5) ? decoded6 : decoded5
}

function buildTripTimeline(ride) {
  return [
    ride?.pickupLabel,
    ...(Array.isArray(ride?.intermediateStops) ? ride.intermediateStops.map((stop) => stop?.label).filter(Boolean) : []),
    ride?.dropoffLabel,
  ].filter(Boolean)
}

export default function RideOperationDetailPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const { rideId } = useParams()
  const { token, can, admin } = useAuth()
  const [ride, setRide] = useState(null)
  const [lostItems, setLostItems] = useState([])
  const [panicAlerts, setPanicAlerts] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [savingCaseId, setSavingCaseId] = useState('')
  const [shareLink, setShareLink] = useState(null)
  const [shareBusy, setShareBusy] = useState(false)
  const [shareMessage, setShareMessage] = useState('')
  const [cancelReason, setCancelReason] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [assigningDriverId, setAssigningDriverId] = useState('')
  const [actionMessage, setActionMessage] = useState('')
  const [reserveReviewing, setReserveReviewing] = useState('')
  const [reserveReviewNote, setReserveReviewNote] = useState('')
  const [reserveMessage, setReserveMessage] = useState('')
  const fromDriverId = location.state?.fromDriverId || ''
  const fromDriverName = location.state?.fromDriverName || 'driver'
  const canCancelRide = admin?.role === 'super_admin' || can('ride_ops.read')
  const acceptedDrivers = Array.isArray(ride?.acceptedDrivers)
    ? ride.acceptedDrivers
    : (Array.isArray(ride?.driverResponses)
      ? ride.driverResponses.filter((item) => ['accepted', 'selected'].includes(String(item.status || '').toLowerCase()))
      : [])
  const isAdminDispatch = Boolean(ride?.isAdminDispatch || ride?.bookingSource === 'admin_dispatch')
  const canAssignAcceptedDriver = Boolean(ride?.canAssignAcceptedDriver)
  const roadAuditRadiusKm = Number(ride?.driverRequestStats?.roadAuditRadiusKm || 8)
  const nearbyNonAcceptingDrivers = Array.isArray(ride?.driverResponses)
    ? ride.driverResponses.filter((item) => item.withinRoadRadius && item.didNotAccept)
    : []

  const refreshRideDetails = async () => {
    const { data } = await axios.get(`${BASE_URL}/api/admin/rides/${rideId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    setRide(data.ride || null)
    setLostItems(Array.isArray(data.lostItems) ? data.lostItems : [])
    setPanicAlerts(Array.isArray(data.panicAlerts) ? data.panicAlerts : [])
  }

  const refreshShareLink = async () => {
    if (!token || !rideId) return
    try {
      const { data } = await axios.get(`${BASE_URL}/api/admin/rides/${rideId}/authority-share`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      setShareLink(data?.shareLink || null)
    } catch {
      setShareLink(null)
    }
  }

  useEffect(() => {
    let active = true

    const load = async ({ background = false } = {}) => {
      if (!token) return
      if (!background) setLoading(true)
      setError('')
      try {
        const { data } = await axios.get(`${BASE_URL}/api/admin/rides/${rideId}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        if (!active) return
        setRide(data.ride || null)
        setLostItems(Array.isArray(data.lostItems) ? data.lostItems : [])
        setPanicAlerts(Array.isArray(data.panicAlerts) ? data.panicAlerts : [])
      } catch (err) {
        if (!active) return
        setError(err?.response?.data?.error || err?.message || 'Failed to load ride details')
      } finally {
        if (active && !background) setLoading(false)
      }
    }

    load()
    refreshShareLink()
    const interval = setInterval(() => {
      if (!active) return
      load({ background: true })
    }, LIVE_TRACK_REFRESH_MS)

    return () => {
      active = false
      clearInterval(interval)
    }
  }, [rideId, token])

  const createAuthorityShare = async () => {
    if (!token || !rideId) return
    setShareBusy(true)
    setShareMessage('')
    setError('')
    try {
      const note = window.prompt('Optional note for this authority share (e.g. ZRP Harare Central)', shareLink?.recipientNote || '')
      if (note === null) {
        setShareBusy(false)
        return
      }
      const { data } = await axios.post(
        `${BASE_URL}/api/admin/rides/${rideId}/authority-share`,
        { recipientNote: note.trim() || null, ttlHours: 6 },
        { headers: { Authorization: `Bearer ${token}` } },
      )
      setShareLink(data?.shareLink || null)
      const url = data?.shareLink?.url
      if (url && navigator?.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(url)
          setShareMessage('Authority share link created and copied to clipboard.')
        } catch {
          setShareMessage('Authority share link created. Copy it from the box below.')
        }
      } else {
        setShareMessage('Authority share link created. Copy it from the box below.')
      }
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to create authority share link')
    } finally {
      setShareBusy(false)
    }
  }

  const revokeAuthorityShare = async () => {
    if (!token || !rideId || !shareLink) return
    if (!window.confirm('Revoke the authority live-share link for this trip?')) return
    setShareBusy(true)
    setShareMessage('')
    setError('')
    try {
      await axios.delete(`${BASE_URL}/api/admin/rides/${rideId}/authority-share`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      setShareLink(null)
      setShareMessage('Authority share link revoked.')
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to revoke authority share link')
    } finally {
      setShareBusy(false)
    }
  }

  const copyShareUrl = async () => {
    if (!shareLink?.url) return
    try {
      await navigator.clipboard.writeText(shareLink.url)
      setShareMessage('Share link copied.')
    } catch {
      window.prompt('Copy this authority share link', shareLink.url)
    }
  }

  const cancelRide = async () => {
    if (!token || !rideId || !ride?.canCancel) return
    const confirmed = window.confirm('Cancel this ride for the passenger and driver?')
    if (!confirmed) return

    setCancelling(true)
    setError('')
    setActionMessage('')
    try {
      await axios.patch(
        `${BASE_URL}/api/admin/rides/${rideId}/cancel`,
        { reason: cancelReason.trim() || undefined },
        { headers: { Authorization: `Bearer ${token}` } },
      )
      setCancelReason('')
      setActionMessage('Ride cancelled.')
      await refreshRideDetails()
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to cancel ride')
    } finally {
      setCancelling(false)
    }
  }

  const assignAcceptedDriver = async (driverUserId, driverName) => {
    if (!token || !rideId || !driverUserId || !canAssignAcceptedDriver) return
    const confirmed = window.confirm(`Assign ${driverName || 'this driver'} to the passenger ride?`)
    if (!confirmed) return

    setAssigningDriverId(driverUserId)
    setError('')
    setActionMessage('')
    try {
      await axios.patch(
        `${BASE_URL}/api/admin/rides/${rideId}/assign-driver`,
        { driverUserId },
        { headers: { Authorization: `Bearer ${token}` } },
      )
      setActionMessage(`${driverName || 'Driver'} assigned to this ride.`)
      await refreshRideDetails()
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to assign driver')
    } finally {
      setAssigningDriverId('')
    }
  }

  const reviewCancellationReserve = async (action) => {
    if (!token || !rideId || !ride?.cancellationCommissionReserve) return
    const isRefund = action === 'refund'
    const confirmed = window.confirm(
      isRefund
        ? 'Approve this cancellation and return the reserved commission to the driver?'
        : 'Reject this cancellation reason and keep the reserved amount as final commission?',
    )
    if (!confirmed) return

    setReserveReviewing(action)
    setReserveMessage('')
    setError('')
    try {
      await axios.patch(
        `${BASE_URL}/api/admin/rides/${rideId}/cancellation-reserve`,
        { action, note: reserveReviewNote.trim() || undefined },
        { headers: { Authorization: `Bearer ${token}` } },
      )
      setReserveReviewNote('')
      setReserveMessage(
        isRefund
          ? 'Cancellation approved and reserved commission refunded.'
          : 'Cancellation rejected and reserved commission captured.',
      )
      await refreshRideDetails()
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to review cancellation reserve')
    } finally {
      setReserveReviewing('')
    }
  }

  const updateLostItemCase = async (item, patch) => {
    if (!token || !item?.id) return
    setSavingCaseId(`lost-${item.id}`)
    setError('')
    try {
      await axios.patch(
        `${BASE_URL}/api/admin/rides/${rideId}/lost-items/${item.id}`,
        patch,
        { headers: { Authorization: `Bearer ${token}` } },
      )
      await refreshRideDetails()
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to update lost item case')
    } finally {
      setSavingCaseId('')
    }
  }

  const updatePanicCase = async (alert, patch) => {
    if (!token || !alert?.id) return
    setSavingCaseId(`panic-${alert.id}`)
    setError('')
    try {
      await axios.patch(
        `${BASE_URL}/api/admin/rides/${rideId}/panic-alerts/${alert.id}`,
        patch,
        { headers: { Authorization: `Bearer ${token}` } },
      )
      await refreshRideDetails()
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to update panic case')
    } finally {
      setSavingCaseId('')
    }
  }

  const routePath = useMemo(() => {
    const pickupPoint = (
      ride?.pickupLat !== null &&
      ride?.pickupLat !== undefined &&
      ride?.pickupLng !== null &&
      ride?.pickupLng !== undefined
    )
      ? { lat: Number(ride.pickupLat), lng: Number(ride.pickupLng) }
      : null
    const dropoffPoint = (
      ride?.dropoffLat !== null &&
      ride?.dropoffLat !== undefined &&
      ride?.dropoffLng !== null &&
      ride?.dropoffLng !== undefined
    )
      ? { lat: Number(ride.dropoffLat), lng: Number(ride.dropoffLng) }
      : null
    const savedRoute = decodePolyline(ride?.routePolyline, pickupPoint, dropoffPoint)
    if (savedRoute.length > 1) return savedRoute
    if (
      ride?.pickupLat === null ||
      ride?.pickupLat === undefined ||
      ride?.pickupLng === null ||
      ride?.pickupLng === undefined ||
      ride?.dropoffLat === null ||
      ride?.dropoffLat === undefined ||
      ride?.dropoffLng === null ||
      ride?.dropoffLng === undefined
    ) {
      return []
    }
    return [
      { lat: Number(ride.pickupLat), lng: Number(ride.pickupLng) },
      ...(Array.isArray(ride?.intermediateStops)
        ? ride.intermediateStops
            .map((stop) => (
              stop?.coordinate
                ? {
                    lat: Number(stop.coordinate.latitude),
                    lng: Number(stop.coordinate.longitude),
                  }
                : null
            ))
            .filter(Boolean)
        : []),
      { lat: Number(ride.dropoffLat), lng: Number(ride.dropoffLng) },
    ]
  }, [ride])

  const tripTimeline = useMemo(() => buildTripTimeline(ride), [ride])

  const mapMarkers = useMemo(() => {
    const stopMarkers = Array.isArray(ride?.intermediateStops)
      ? ride.intermediateStops
          .map((stop, index) => (
            stop?.coordinate
              ? {
                  id: `stop-${index}`,
                  lat: Number(stop.coordinate.latitude),
                  lng: Number(stop.coordinate.longitude),
                  color: index < Number(ride?.currentStopIndex || 0) ? '#94a3b8' : '#f97316',
                  title: `Stop ${index + 1}`,
                  label: stop.label || `Stop ${index + 1}`,
                }
              : null
          ))
          .filter(Boolean)
      : []
    const markers = []
    if (routePath.length > 0) {
      markers.push({
        id: 'pickup',
        lat: routePath[0].lat,
        lng: routePath[0].lng,
        color: '#111827',
        title: 'Pickup',
        label: 'Pickup',
        selected: true,
      })
    }
    markers.push(...stopMarkers)
    if (routePath.length > 1) {
      markers.push({
        id: 'dropoff',
        lat: routePath[routePath.length - 1].lat,
        lng: routePath[routePath.length - 1].lng,
        color: '#059669',
        title: 'Drop-off',
        label: 'Drop-off',
      })
    }
    if (
      ride?.driverCurrentLat !== null &&
      ride?.driverCurrentLat !== undefined &&
      ride?.driverCurrentLng !== null &&
      ride?.driverCurrentLng !== undefined
    ) {
      markers.push({
        id: 'driver-live',
        lat: Number(ride.driverCurrentLat),
        lng: Number(ride.driverCurrentLng),
        color: '#2563eb',
        title: 'Driver (live)',
        label: 'Driver',
      })
    }
    return markers
  }, [ride?.currentStopIndex, ride?.intermediateStops, routePath])

  const mapPaths = useMemo(() => (
    routePath.length > 1
      ? [{ id: 'ride-route', points: routePath, color: '#2563eb', width: 0.8 }]
      : []
  ), [routePath])

  if (loading) {
    return <section className="border border-slate-300 bg-white p-6 text-sm text-slate-600">Loading ride details...</section>
  }

  if (!ride) {
    return <section className="border border-slate-300 bg-white p-6 text-sm text-slate-700">{error || 'Ride not found.'}</section>
  }

  return (
    <section className="space-y-3">
      <div className="border border-slate-300 bg-white px-4 py-3">
        {fromDriverId ? (
          <button
            type="button"
            onClick={() => navigate(`/dashboard/drivers/${fromDriverId}`)}
            className="mb-2 inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-500 hover:text-slate-800"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true">
              <path d="M15 6 9 12l6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Back To {fromDriverName}
          </button>
        ) : null}
        <h1 className="text-sm font-semibold text-slate-900">Ride Details</h1>
        <p className="text-xs text-slate-500">View the full trip route, trip state, and timing from pickup to drop-off.</p>
      </div>

      <div className="border border-rose-200 bg-rose-50 px-4 py-3">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wide text-rose-700">Authority live share</p>
            <p className="mt-1 text-xs text-rose-800/80">
              Create a public tracking page authorities can open without admin login. Updates every 5 seconds while the link is active.
            </p>
            {shareLink?.url ? (
              <div className="mt-3 space-y-1">
                <p className="break-all text-xs font-medium text-slate-800">{shareLink.url}</p>
                <p className="text-[11px] text-slate-600">
                  Expires: {formatDateTime(shareLink.expiresAt)}
                  {shareLink.recipientNote ? ` · Note: ${shareLink.recipientNote}` : ''}
                  {shareLink.viewCount ? ` · Views: ${shareLink.viewCount}` : ''}
                </p>
              </div>
            ) : (
              <p className="mt-2 text-xs text-slate-600">No active authority share link for this ride.</p>
            )}
            {shareMessage ? <p className="mt-2 text-xs font-medium text-emerald-700">{shareMessage}</p> : null}
          </div>
          <div className="flex flex-col gap-2 xl:min-w-[220px]">
            <button
              type="button"
              disabled={shareBusy}
              onClick={createAuthorityShare}
              className="rounded-md bg-rose-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-60"
            >
              {shareLink ? 'Refresh / reopen share link' : 'Share with authorities'}
            </button>
            {shareLink?.url ? (
              <>
                <button
                  type="button"
                  disabled={shareBusy}
                  onClick={copyShareUrl}
                  className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 disabled:opacity-60"
                >
                  Copy link
                </button>
                <a
                  href={shareLink.url}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-md border border-slate-300 bg-white px-3 py-2 text-center text-xs font-semibold text-slate-700"
                >
                  Open share page
                </a>
                <button
                  type="button"
                  disabled={shareBusy}
                  onClick={revokeAuthorityShare}
                  className="rounded-md bg-slate-900 px-3 py-2 text-xs font-semibold text-white disabled:opacity-60"
                >
                  Revoke link
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>

      <div className="overflow-hidden border border-slate-300 bg-white">
        <div className="border-b border-slate-300 bg-[#0f172a] px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-200">
          {ride.publicId || `Ride #${ride.id}`}
        </div>

        <div className="grid gap-3 p-4 xl:grid-cols-[1.35fr_1fr]">
          <div className="space-y-3">
            <div className="overflow-hidden border border-slate-200 bg-white">
              <div className="border-b border-slate-200 px-4 py-2">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">Trip Map</h2>
              </div>
              <div className="h-[420px] bg-slate-100">
                <GeoPlotMap
                  markers={mapMarkers}
                  paths={mapPaths}
                  emptyMessage={routePath.length ? 'Map points are still being prepared.' : 'Pickup and drop-off coordinates are missing for this ride.'}
                />
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <DetailField label="Pickup" value={ride.pickupLabel} />
              <DetailField label="Dropoff" value={ride.dropoffLabel} />
              <DetailField label="Current Target" value={ride.currentTargetLabel || ride.dropoffLabel} />
              <DetailField label="Current Stop Index" value={String(Number(ride.currentStopIndex || 0))} />
              <DetailField label="Actual Distance" value={`${coalesceNumber(ride.actualDistanceKm, ride.routeDistanceKm, ride.estimatedDistanceKm).toFixed(1)} km`} />
              <DetailField label="Actual Time" value={`${coalesceNumber(ride.actualMinutes, ride.routeDurationMinutes, ride.estimatedMinutes)} min`} />
            </div>

            {tripTimeline.length > 2 ? (
              <div className="border border-slate-200 bg-slate-50 px-4 py-4">
                <p className="text-[11px] uppercase tracking-wide text-slate-500">Stop Timeline</p>
                <div className="mt-3 space-y-3">
                  {tripTimeline.map((label, index) => {
                    const isPickup = index === 0
                    const isDropoff = index === tripTimeline.length - 1
                    const stopSequenceIndex = Math.max(0, index - 1)
                    const isCompletedStop = !isPickup && !isDropoff && stopSequenceIndex < Number(ride.currentStopIndex || 0)
                    const isCurrentStop = !isPickup && !isDropoff && stopSequenceIndex === Number(ride.currentStopIndex || 0)
                    return (
                      <div key={`${label}-${index}`} className="flex items-start gap-3">
                        <span
                          className="mt-1 inline-block h-3 w-3 rounded-full"
                          style={{
                            backgroundColor: isPickup
                              ? '#2563eb'
                              : isDropoff
                                ? '#111827'
                                : isCompletedStop
                                  ? '#94a3b8'
                                  : isCurrentStop
                                    ? '#f97316'
                                    : '#cbd5e1',
                          }}
                        />
                        <div>
                          <p className="text-sm font-semibold text-slate-900">
                            {isPickup ? 'Pickup' : isDropoff ? 'Final destination' : `Stop ${stopSequenceIndex + 1}`}
                          </p>
                          <p className="text-sm text-slate-600">{label}</p>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>

          <div className="space-y-3">
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-1">
              <DetailField label="Rider" value={ride.rider} />
              <DetailField
                label="Rider phone"
                value={
                  ride.riderPhone ? (
                    <a href={`tel:${ride.riderPhone}`} className="text-indigo-700 hover:underline">
                      {ride.riderPhone}
                    </a>
                  ) : 'Not shared'
                }
              />
              <DetailField
                label="People on trip"
                value={
                  Number(ride.passengerCount || 0) === 1
                    ? '1 person'
                    : `${Number(ride.passengerCount || 0) || '-'} people`
                }
              />
              <DetailField label="Driver" value={ride.driver} />
              <DetailField label="Status" value={ride.status} />
              <DetailField label="Tier" value={ride.tierName || ride.tierKey} />
              {ride.safetyPinRequired ? (
                <div className="border border-emerald-200 bg-emerald-50 px-3 py-3 md:col-span-2 xl:col-span-1">
                  <p className="text-[11px] uppercase tracking-wide text-emerald-700">Night Safety PIN</p>
                  <p className="mt-1 font-mono text-2xl font-semibold tracking-[0.35em] text-emerald-900">
                    {ride.safetyPin || '----'}
                  </p>
                  <p className="mt-2 text-xs text-emerald-800/80">
                    {ride.safetyPinVerified
                      ? `Verified${ride.safetyPinVerifiedAt ? ` · ${formatDateTime(ride.safetyPinVerifiedAt)}` : ''}`
                      : ride.safetyPinLocked
                        ? `Locked · ${Number(ride.safetyPinAttempts || 0)}/${Number(ride.safetyPinMaxAttempts || 0)} attempts`
                        : `Waiting · ${Number(ride.safetyPinAttempts || 0)}/${Number(ride.safetyPinMaxAttempts || 0)} attempts`}
                  </p>
                </div>
              ) : (
                <DetailField label="Night Safety PIN" value="Not required" />
              )}
              <DetailField label="Market" value={`${ride.countryCode === 'ZA' ? 'South Africa' : 'Zimbabwe'} · ${ride.currencyCode || 'USD'}`} />
              <DetailField label="Fare" value={`${ride.currencyCode || 'USD'} ${Number(ride.estimatedAmount || 0).toFixed(2)}`} />
              <DetailField label="Original Fare" value={`${ride.currencyCode || 'USD'} ${Number(ride.originalEstimatedAmount || ride.estimatedAmount || 0).toFixed(2)}`} />
              <DetailField label="Discount Code" value={ride.discountCode || '-'} />
              <DetailField label="Discount" value={`${ride.currencyCode || 'USD'} ${Number(ride.discountAmount || 0).toFixed(2)}`} />
              <DetailField label="Driver Reimbursement" value={`${ride.currencyCode || 'USD'} ${Number(ride.driverReimbursementAmount || 0).toFixed(2)}`} />
              <DetailField label="Tip" value={`${ride.currencyCode || 'USD'} ${Number(ride.tipAmount || 0).toFixed(2)}`} />
              <DetailField label="Total" value={`${ride.currencyCode || 'USD'} ${Number(ride.totalAmount || 0).toFixed(2)}`} />
              <DetailField label="Estimated Distance" value={`${Number(ride.estimatedDistanceKm || 0).toFixed(1)} km`} />
              <DetailField label="Estimated Time" value={`${Number(ride.estimatedMinutes || 0)} min`} />
              <DetailField label="Driver Rating" value={formatRating(ride.passengerDriverRating, ride.passengerDriverReview)} />
              <DetailField label="Driver Rating Tags" value={formatTagList(ride.passengerDriverFeedbackTags)} />
              <DetailField label="Passenger Rating" value={formatRating(ride.driverPassengerRating, ride.driverPassengerReview)} />
              <DetailField label="Passenger Rating Tags" value={formatTagList(ride.driverPassengerFeedbackTags)} />
              <DetailField label="Requested At" value={formatDateTime(ride.requestedAt)} />
              <DetailField label="Assigned At" value={formatDateTime(ride.assignedAt)} />
              <DetailField label="Arrived At" value={formatDateTime(ride.arrivedAt)} />
              <DetailField label="Started At" value={formatDateTime(ride.startedAt)} />
              <DetailField label="Completed At" value={formatDateTime(ride.completedAt)} />
              <DetailField label="Cancelled At" value={formatDateTime(ride.cancelledAt)} />
              <DetailField
                label="Driver Live Location"
                value={
                  ride.driverCurrentLat !== null && ride.driverCurrentLng !== null
                    ? `${Number(ride.driverCurrentLat).toFixed(5)}, ${Number(ride.driverCurrentLng).toFixed(5)}`
                    : '-'
                }
              />
              <DetailField label="Driver Last Seen" value={formatDateTime(ride.driverLastSeenAt)} />
              <DetailField
                label="Cancelled By"
                value={
                  ride.cancelledAt || ride.status === 'Cancelled'
                    ? ride.cancelledByLabel || 'Unknown'
                    : '-'
                }
              />
            </div>

            {ride.cancellationReason ? (
              <div className="border border-slate-200 bg-slate-50 px-4 py-3">
                <p className="text-[11px] uppercase tracking-wide text-slate-500">Cancellation Reason</p>
                <p className="mt-1 text-sm text-slate-700">{ride.cancellationReason}</p>
              </div>
            ) : null}

            {ride.cancellationCommissionReserve ? (
              <div className="border border-orange-200 bg-orange-50 px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-orange-800">
                      Trip commission reserve
                    </p>
                    <p className="mt-1 text-sm font-semibold text-slate-900">
                      {ride.cancellationCommissionReserve.currency} {Number(ride.cancellationCommissionReserve.reservedAmount || 0).toFixed(2)}
                    </p>
                    <p className="mt-1 text-xs text-orange-900/80">
                      Held at {Number(ride.cancellationCommissionReserve.commissionRatePercent || 0).toFixed(2)}% when the driver was assigned.
                    </p>
                  </div>
                  <span className="rounded-full border border-orange-300 bg-white px-3 py-1 text-xs font-semibold uppercase text-orange-800">
                    {ride.cancellationCommissionReserve.status}
                  </span>
                </div>

                {ride.cancellationCommissionReserve.status === 'pending' && ['cancelled', 'expired'].includes(String(ride.rawStatus || '').toLowerCase()) ? (
                  <>
                    <textarea
                      value={reserveReviewNote}
                      onChange={(event) => setReserveReviewNote(event.target.value)}
                      rows={3}
                      placeholder="Optional admin review note"
                      className="mt-3 w-full border border-orange-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-orange-400"
                    />
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={Boolean(reserveReviewing)}
                        onClick={() => reviewCancellationReserve('refund')}
                        className="rounded-md bg-emerald-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-60"
                      >
                        {reserveReviewing === 'refund' ? 'Refunding...' : 'Approve cancellation & refund'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(reserveReviewing)}
                        onClick={() => reviewCancellationReserve('capture')}
                        className="rounded-md bg-rose-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-60"
                      >
                        {reserveReviewing === 'capture' ? 'Capturing...' : 'Reject reason & keep commission'}
                      </button>
                    </div>
                  </>
                ) : ride.cancellationCommissionReserve.status === 'pending' ? (
                  <p className="mt-3 text-xs text-slate-700">
                    The amount stays reserved while the ride is active. It will be captured automatically when completed or held for admin review if cancelled.
                  </p>
                ) : (
                  <p className="mt-3 text-xs text-slate-700">
                    {ride.cancellationCommissionReserve.status === 'captured' && !ride.cancellationCommissionReserve.reviewedByAdminName
                      ? `Automatically captured when the ride completed on ${formatDateTime(ride.cancellationCommissionReserve.reviewedAt)}.`
                      : `Reviewed by ${ride.cancellationCommissionReserve.reviewedByAdminName || 'Admin'} on ${formatDateTime(ride.cancellationCommissionReserve.reviewedAt)}.`}
                    {ride.cancellationCommissionReserve.reviewNote
                      ? ` Note: ${ride.cancellationCommissionReserve.reviewNote}`
                      : ''}
                  </p>
                )}
                {reserveMessage ? <p className="mt-2 text-xs font-medium text-emerald-700">{reserveMessage}</p> : null}
              </div>
            ) : null}

            {canCancelRide && ride.canCancel ? (
              <div className="border border-amber-200 bg-amber-50 px-4 py-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-800">Cancel ride</p>
                <p className="mt-1 text-xs text-amber-900/80">
                  Cancels for both passenger and driver and notifies them in the app.
                </p>
                <textarea
                  value={cancelReason}
                  onChange={(event) => setCancelReason(event.target.value)}
                  rows={3}
                  placeholder="Optional reason (shown on the ride record)"
                  className="mt-3 w-full border border-amber-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-amber-400"
                />
                <button
                  type="button"
                  disabled={cancelling}
                  onClick={cancelRide}
                  className="mt-3 rounded-md bg-rose-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-60"
                >
                  {cancelling ? 'Cancelling...' : 'Cancel this ride'}
                </button>
                {actionMessage ? <p className="mt-2 text-xs font-medium text-emerald-700">{actionMessage}</p> : null}
              </div>
            ) : null}

            <div className="border border-indigo-200 bg-indigo-50 px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-indigo-800">
                    Drivers who accepted
                  </p>
                  <p className="mt-1 text-xs text-indigo-900/80">
                    {isAdminDispatch
                      ? 'Admin-booked rides auto-assign the first accept. You can also assign manually if needed.'
                      : 'These drivers accepted and are waiting for passenger selection.'}
                  </p>
                </div>
                <span className="text-sm font-semibold text-indigo-800">{acceptedDrivers.length}</span>
              </div>
              {acceptedDrivers.length ? (
                <div className="mt-3 space-y-3">
                  {acceptedDrivers.map((item) => (
                    <div key={`accepted-${item.id}`} className="border border-indigo-200 bg-white px-3 py-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <p className="text-sm font-semibold text-slate-900">{item.driverName || 'Driver'}</p>
                          <p className="mt-1 text-xs text-slate-500">Phone: {item.driverPhone || '-'}</p>
                          <p className="mt-1 text-xs text-slate-500">
                            {[item.tierName, item.vehicleLabel].filter(Boolean).join(' · ') || 'Vehicle details pending'}
                          </p>
                          <p className="mt-1 text-xs text-slate-500">Accepted: {formatDateTime(item.respondedAt)}</p>
                        </div>
                        <div className="flex flex-col items-end gap-2">
                          <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${driverResponseBadgeClass(item.status)}`}>
                            {formatDriverResponseStatus(item.status, { isAdminDispatch })}
                          </span>
                          {canAssignAcceptedDriver && item.status === 'accepted' ? (
                            <button
                              type="button"
                              disabled={Boolean(assigningDriverId)}
                              onClick={() => assignAcceptedDriver(item.driverUserId, item.driverName)}
                              className="rounded-md bg-indigo-700 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                            >
                              {assigningDriverId === item.driverUserId ? 'Assigning...' : 'Assign driver'}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-sm text-indigo-900/70">
                  No accepts yet. Nearby drivers still have the request open.
                </p>
              )}
            </div>

            <div className="border border-slate-200 bg-slate-50 px-4 py-3">
              <div className="flex items-center justify-between">
                <p className="text-[11px] uppercase tracking-wide text-slate-500">Driver Request Timeline</p>
                <span className="text-xs font-semibold text-slate-600">{Array.isArray(ride.driverResponses) ? ride.driverResponses.length : 0}</span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-6">
                {[
                  ['Offered', ride.driverRequestStats?.offeredCount || 0],
                  ['Online', ride.driverRequestStats?.onlineAtOfferCount || 0],
                  ['App active', ride.driverRequestStats?.presenceSnapshotAvailable ? (ride.driverRequestStats?.recentlyActiveAtOfferCount || 0) : '—'],
                  ['Opened', ride.driverRequestStats?.openedCount || 0],
                  ['Accepted', ride.driverRequestStats?.acceptedCount || 0],
                  [`Within ${roadAuditRadiusKm} km, no accept`, ride.driverRequestStats?.withinRoadRadiusDidNotAcceptCount || 0],
                ].map(([label, value]) => (
                  <div key={label} className="border border-slate-200 bg-white px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
                    <p className="mt-1 text-lg font-semibold text-slate-900">{value}</p>
                  </div>
                ))}
              </div>
              {nearbyNonAcceptingDrivers.length ? (
                <div className="mt-3 border border-amber-200 bg-amber-50 px-3 py-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-800">
                    Within {roadAuditRadiusKm} km by road and did not accept
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {nearbyNonAcceptingDrivers.map((item) => (
                      <span key={`nearby-${item.id}`} className="rounded-full bg-white px-3 py-1 text-xs font-medium text-amber-900 ring-1 ring-amber-200">
                        {item.driverName || 'Driver'} · {Number(item.roadDistanceKm).toFixed(1)} km
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {Array.isArray(ride.driverResponses) && ride.driverResponses.length ? (
                <div className="mt-3 space-y-3">
                  {ride.driverResponses.map((item) => (
                    <div key={item.id} className="border border-slate-200 bg-white px-3 py-3">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-semibold text-slate-900">{item.driverName || 'Driver'}</p>
                        <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${driverResponseBadgeClass(item.status)}`}>
                          {formatDriverResponseStatus(item.status, { isAdminDispatch })}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">Phone: {item.driverPhone || '-'}</p>
                      <p className="mt-1 text-xs text-slate-500">
                        {[item.tierName, item.vehicleLabel].filter(Boolean).join(' · ') || 'Vehicle details pending'}
                      </p>
                      <div className="mt-2 grid gap-2 md:grid-cols-2">
                        <p className="text-xs text-slate-500">Opened: {formatDateTime(item.openedAt || item.viewedAt)}</p>
                        <p className="text-xs text-slate-500">App active at offer: {item.recentlyActiveAtOffer === null ? 'Not recorded' : item.recentlyActiveAtOffer ? 'Yes' : 'No'}</p>
                        <p className="text-xs text-slate-500">Last seen at offer: {formatDateTime(item.lastSeenAtOffer)}</p>
                        <p className="text-xs text-slate-500">
                          Road distance at offer: {item.roadDistanceSource === 'osm' && item.roadDistanceKm !== null
                            ? `${Number(item.roadDistanceKm).toFixed(1)} km (${item.roadDurationMinutes || '—'} min)`
                            : item.roadDistanceSource === 'fallback'
                              ? 'Road service unavailable'
                              : item.straightLineDistanceKm !== null && Number(item.straightLineDistanceKm) > roadAuditRadiusKm
                                ? `Outside audit radius · ${Number(item.straightLineDistanceKm).toFixed(1)} km direct`
                              : item.straightLineDistanceKm !== null
                                ? `Pending road check · ${Number(item.straightLineDistanceKm).toFixed(1)} km direct`
                                : 'Not recorded'}
                        </p>
                        <p className="text-xs text-slate-500">Within {roadAuditRadiusKm} km by road: {item.withinRoadRadius ? 'Yes' : 'No'}</p>
                        <p className="text-xs text-slate-500">Responded: {formatDateTime(item.respondedAt)}</p>
                        <p className="text-xs text-slate-500">Selected: {formatDateTime(item.selectedAt)}</p>
                        <p className="text-xs text-slate-500">Last change: {formatDateTime(item.updatedAt || item.createdAt)}</p>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-500">No driver response events recorded for this ride.</p>
              )}
            </div>

            <div className="border border-slate-200 bg-slate-50 px-4 py-3">
              <div className="flex items-center justify-between">
                <p className="text-[11px] uppercase tracking-wide text-slate-500">Panic Alerts</p>
                <span className="text-xs font-semibold text-slate-600">{panicAlerts.length}</span>
              </div>
              {panicAlerts.length ? (
                <div className="mt-3 space-y-3">
                  {panicAlerts.map((alert) => (
                    <div key={alert.id} className="border border-rose-200 bg-white px-3 py-3">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-semibold text-slate-900">{alert.actorName || alert.actorRole}</p>
                        <span className="inline-flex rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-medium uppercase text-rose-700 ring-1 ring-rose-200">
                          {alert.status}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">{formatDateTime(alert.createdAt)}</p>
                      <p className="mt-2 text-sm text-slate-700">{alert.message || 'Panic alert sent.'}</p>
                      <p className="mt-2 text-xs text-slate-500">
                        Stage: {alert.alertStage || '-'} {alert.latitude !== null && alert.longitude !== null ? `- ${alert.latitude}, ${alert.longitude}` : ''}
                      </p>
                      <p className="mt-2 text-xs text-slate-500">
                        Case: {alert.caseReference || '-'} · Priority: {alert.casePriority || '-'} · Follow-up: {alert.followUpStatus || '-'}
                      </p>
                      {alert.followUpNote ? <p className="mt-2 text-xs text-slate-600">Follow-up note: {alert.followUpNote}</p> : null}
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={savingCaseId === `panic-${alert.id}`}
                          onClick={() => updatePanicCase(alert, { status: 'reviewed', followUpStatus: 'monitoring' })}
                          className="rounded-md bg-slate-900 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                        >
                          Mark reviewing
                        </button>
                        <button
                          type="button"
                          disabled={savingCaseId === `panic-${alert.id}`}
                          onClick={() => updatePanicCase(alert, { followUpStatus: 'police_alerted', casePriority: 'critical' })}
                          className="rounded-md bg-rose-600 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                        >
                          Police alerted
                        </button>
                        <button
                          type="button"
                          disabled={savingCaseId === `panic-${alert.id}`}
                          onClick={() => {
                            const followUpNote = window.prompt('Add follow-up note', alert.followUpNote || '')
                            if (followUpNote === null) return
                            updatePanicCase(alert, { status: 'resolved', followUpStatus: 'resolved', followUpNote })
                          }}
                          className="rounded-md bg-emerald-600 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                        >
                          Resolve case
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-500">No panic alerts recorded for this ride.</p>
              )}
            </div>

            <div className="border border-slate-200 bg-slate-50 px-4 py-3">
              <div className="flex items-center justify-between">
                <p className="text-[11px] uppercase tracking-wide text-slate-500">Lost Items</p>
                <span className="text-xs font-semibold text-slate-600">{lostItems.length}</span>
              </div>
              {lostItems.length ? (
                <div className="mt-3 space-y-3">
                  {lostItems.map((item) => (
                    <div key={item.id} className="border border-amber-200 bg-white px-3 py-3">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-semibold text-slate-900">{item.status}</p>
                        <span className="text-xs text-slate-500">{formatDateTime(item.createdAt)}</span>
                      </div>
                      <p className="mt-2 text-sm text-slate-700">{item.itemDescription}</p>
                      <p className="mt-2 text-xs text-slate-500">Contact: {item.contactPhone || '-'}</p>
                      <p className="mt-2 text-xs text-slate-500">
                        Case: {item.caseReference || '-'} · Priority: {item.casePriority || '-'} · Follow-up: {item.followUpStatus || '-'}
                      </p>
                      {item.followUpNote ? <p className="mt-2 text-xs text-slate-600">Follow-up note: {item.followUpNote}</p> : null}
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={savingCaseId === `lost-${item.id}`}
                          onClick={() => updateLostItemCase(item, { status: 'contacted', followUpStatus: 'contacted' })}
                          className="rounded-md bg-slate-900 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                        >
                          Mark contacted
                        </button>
                        <button
                          type="button"
                          disabled={savingCaseId === `lost-${item.id}`}
                          onClick={() => {
                            const followUpNote = window.prompt('Add follow-up note', item.followUpNote || '')
                            if (followUpNote === null) return
                            updateLostItemCase(item, { status: 'returned', followUpStatus: 'resolved', followUpNote, casePriority: 'high' })
                          }}
                          className="rounded-md bg-emerald-600 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                        >
                          Mark returned
                        </button>
                        <button
                          type="button"
                          disabled={savingCaseId === `lost-${item.id}`}
                          onClick={() => {
                            const followUpNote = window.prompt('Add admin note', item.followUpNote || item.adminNote || '')
                            if (followUpNote === null) return
                            updateLostItemCase(item, { status: 'closed', followUpStatus: 'closed', followUpNote })
                          }}
                          className="rounded-md bg-amber-600 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-60"
                        >
                          Close case
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-500">No lost item reports for this ride.</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
