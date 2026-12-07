import { useEffect, useMemo, useRef, useState } from 'react'
import { OSM_RASTER_STYLE, createBoundsFromCoordinates } from '../lib/osmMap'

const DEFAULT_CENTER = { lat: -20.1596, lng: 28.581 }
const MAPLIBRE_SCRIPT_SRC = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js'
const MAPLIBRE_STYLE_HREF = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css'

function isFiniteNumber(value) {
  return Number.isFinite(Number(value))
}

function normalizePoint(point) {
  const lat = Number(point?.lat)
  const lng = Number(point?.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  return { lat, lng }
}

function toLngLat(point) {
  const normalized = normalizePoint(point)
  if (!normalized) return null
  return [normalized.lng, normalized.lat]
}

function ensureMapLibreAssets() {
  if (window.maplibregl) return Promise.resolve(window.maplibregl)
  return new Promise((resolve, reject) => {
    let link = document.querySelector(`link[data-maplibre="1"]`)
    if (!link) {
      link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = MAPLIBRE_STYLE_HREF
      link.dataset.maplibre = '1'
      document.head.appendChild(link)
    }

    const existing = document.querySelector(`script[src="${MAPLIBRE_SCRIPT_SRC}"]`)
    if (existing) {
      existing.addEventListener('load', () => resolve(window.maplibregl), { once: true })
      existing.addEventListener('error', () => reject(new Error('Failed to load map library')), { once: true })
      return
    }

    const script = document.createElement('script')
    script.src = MAPLIBRE_SCRIPT_SRC
    script.async = true
    script.onload = () => resolve(window.maplibregl)
    script.onerror = () => reject(new Error('Failed to load map library'))
    document.body.appendChild(script)
  })
}

export default function GeoPlotMap({
  bounds: providedBounds,
  markers = [],
  paths = [],
  heatPoints = [],
  emptyMessage = 'No coordinates available.',
  onMapClick,
  onBoundsChange,
  fitToGeometry = true,
  initialCenter = DEFAULT_CENTER,
  initialZoom = 12,
}) {
  const mapContainerRef = useRef(null)
  const mapRef = useRef(null)
  const markerRefs = useRef([])
  const [mapReady, setMapReady] = useState(false)
  const [mapError, setMapError] = useState('')

  const normalizedMarkers = useMemo(
    () => (markers || []).map((marker) => {
      const point = normalizePoint(marker)
      if (!point) return null
      return { ...marker, lat: point.lat, lng: point.lng }
    }).filter(Boolean),
    [markers],
  )

  const normalizedPaths = useMemo(
    () => (paths || []).map((path) => ({
      ...path,
      points: Array.isArray(path?.points) ? path.points.map((point) => normalizePoint(point)).filter(Boolean) : [],
    })),
    [paths],
  )

  const normalizedHeatPoints = useMemo(
    () => (heatPoints || []).map((point) => {
      const normalized = normalizePoint(point)
      if (!normalized) return null
      return {
        ...point,
        lat: normalized.lat,
        lng: normalized.lng,
        weight: Math.max(0, Math.min(Number(point?.weight ?? point?.intensity ?? 0), 1)),
        count: Math.max(Number(point?.count ?? point?.requests ?? 1), 1),
      }
    }).filter(Boolean),
    [heatPoints],
  )

  const hasGeometry = useMemo(() => {
    if (normalizedMarkers.length || normalizedHeatPoints.length) return true
    return normalizedPaths.some((path) => (path.points || []).length > 1)
  }, [normalizedHeatPoints, normalizedMarkers, normalizedPaths])

  const coordinateList = useMemo(
    () => normalizedMarkers.map((marker) => ({
      id: marker.id,
      label: marker.label || marker.title || marker.id || 'Point',
      lat: marker.lat,
      lng: marker.lng,
    })).slice(0, 8),
    [normalizedMarkers],
  )

  useEffect(() => {
    let cancelled = false

    const initMap = async () => {
      try {
        const maplibregl = await ensureMapLibreAssets()
        if (cancelled || !mapContainerRef.current || mapRef.current) return

        const map = new maplibregl.Map({
          container: mapContainerRef.current,
          style: OSM_RASTER_STYLE,
          center: [Number(initialCenter?.lng) || DEFAULT_CENTER.lng, Number(initialCenter?.lat) || DEFAULT_CENTER.lat],
          zoom: Number(initialZoom) || 12,
          attributionControl: true,
        })

        map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right')
        map.on('load', () => {
          if (cancelled) return
          mapRef.current = map
          setMapReady(true)
        })
      } catch (error) {
        if (cancelled) return
        setMapError(error?.message || 'Map failed to load')
      }
    }

    initMap()
    return () => {
      cancelled = true
      if (mapRef.current) {
        mapRef.current.remove()
        mapRef.current = null
      }
      markerRefs.current = []
      setMapReady(false)
    }
  }, [])

  useEffect(() => {
    if (!mapReady || !mapRef.current) return
    const map = mapRef.current
    const maplibregl = window.maplibregl
    if (!maplibregl) return

    markerRefs.current.forEach((m) => m.remove())
    markerRefs.current = []

    const lineFeatures = normalizedPaths
      .filter((path) => Array.isArray(path.points) && path.points.length > 1)
      .map((path) => ({
        type: 'Feature',
        properties: {
          color: path.color || '#2563eb',
        },
        geometry: {
          type: 'LineString',
          coordinates: path.points.map((point) => [point.lng, point.lat]),
        },
      }))

    const sourceId = 'geo-plot-lines'
    const layerId = 'geo-plot-lines-layer'
    const source = map.getSource(sourceId)
    const data = { type: 'FeatureCollection', features: lineFeatures }
    if (source) {
      source.setData(data)
    } else {
      map.addSource(sourceId, { type: 'geojson', data })
      map.addLayer({
        id: layerId,
        type: 'line',
        source: sourceId,
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#2563eb'],
          'line-width': 4,
          'line-opacity': 0.85,
        },
      })
    }

    const heatSourceId = 'geo-plot-heat'
    const heatLayerId = 'geo-plot-heat-layer'
    const heatData = {
      type: 'FeatureCollection',
      features: normalizedHeatPoints.map((point) => ({
        type: 'Feature',
        properties: {
          weight: point.weight,
          count: point.count,
          label: point.label || '',
        },
        geometry: {
          type: 'Point',
          coordinates: [point.lng, point.lat],
        },
      })),
    }
    const heatSource = map.getSource(heatSourceId)
    if (heatSource) {
      heatSource.setData(heatData)
    } else {
      map.addSource(heatSourceId, { type: 'geojson', data: heatData })
      map.addLayer({
        id: heatLayerId,
        type: 'heatmap',
        source: heatSourceId,
        maxzoom: 18,
        paint: {
          'heatmap-weight': ['interpolate', ['linear'], ['get', 'weight'], 0, 0.1, 1, 1],
          'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 3, 0.8, 14, 2.4],
          'heatmap-color': [
            'interpolate',
            ['linear'],
            ['heatmap-density'],
            0, 'rgba(37, 99, 235, 0)',
            0.18, 'rgba(59, 130, 246, 0.65)',
            0.38, 'rgba(16, 185, 129, 0.72)',
            0.58, 'rgba(250, 204, 21, 0.82)',
            0.78, 'rgba(249, 115, 22, 0.9)',
            1, 'rgba(220, 38, 38, 0.96)',
          ],
          'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 3, 14, 10, 30, 16, 48],
          'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.75, 17, 0.9],
        },
      })
    }

    normalizedMarkers.forEach((marker) => {
      const element = document.createElement('button')
      element.type = 'button'
      const size = marker.size || (marker.variant === 'driver' ? 18 : 12)
      const isSelected = marker.selected === true
      element.style.width = `${isSelected ? size + 6 : size}px`
      element.style.height = `${isSelected ? size + 6 : size}px`
      element.style.borderRadius = '50%'
      element.style.border = '2px solid #ffffff'
      element.style.backgroundColor = marker.color || '#2563eb'
      element.style.boxShadow = '0 1px 3px rgba(0,0,0,0.25)'
      element.style.cursor = marker.onClick ? 'pointer' : 'default'
      if (marker.title || marker.label) {
        element.title = marker.title || marker.label
      }
      if (typeof marker.onClick === 'function') {
        element.addEventListener('click', marker.onClick)
      }
      const markerInstance = new maplibregl.Marker({ element, anchor: 'center' })
        .setLngLat([marker.lng, marker.lat])
        .addTo(map)
      if (marker.label) {
        markerInstance.setPopup(new maplibregl.Popup({ offset: 16 }).setText(String(marker.label)))
      }
      markerRefs.current.push(markerInstance)
    })

    const allPoints = [
      ...normalizedMarkers.map((marker) => ({ lat: marker.lat, lng: marker.lng })),
      ...normalizedHeatPoints.map((point) => ({ lat: point.lat, lng: point.lng })),
      ...normalizedPaths.flatMap((path) => path.points || []),
    ]
    const autoBounds = createBoundsFromCoordinates(allPoints)
    const boundsToUse = (
      providedBounds &&
      isFiniteNumber(providedBounds.minLat) &&
      isFiniteNumber(providedBounds.minLng) &&
      isFiniteNumber(providedBounds.maxLat) &&
      isFiniteNumber(providedBounds.maxLng)
    )
      ? {
          minLat: Number(providedBounds.minLat),
          minLng: Number(providedBounds.minLng),
          maxLat: Number(providedBounds.maxLat),
          maxLng: Number(providedBounds.maxLng),
        }
      : autoBounds

    if (!fitToGeometry) {
      return
    }

    if (boundsToUse) {
      map.fitBounds(
        [
          [boundsToUse.minLng, boundsToUse.minLat],
          [boundsToUse.maxLng, boundsToUse.maxLat],
        ],
        { padding: 48, duration: 450, maxZoom: 16 },
      )
    } else {
      map.flyTo({ center: [DEFAULT_CENTER.lng, DEFAULT_CENTER.lat], zoom: 12, duration: 450 })
    }
  }, [fitToGeometry, mapReady, normalizedHeatPoints, normalizedMarkers, normalizedPaths, providedBounds])

  useEffect(() => {
    if (!mapReady || !mapRef.current || fitToGeometry) return
    const lat = Number(initialCenter?.lat)
    const lng = Number(initialCenter?.lng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return
    mapRef.current.flyTo({
      center: [lng, lat],
      zoom: Number(initialZoom) || 12,
      duration: 350,
    })
  }, [fitToGeometry, initialCenter?.lat, initialCenter?.lng, initialZoom, mapReady])

  useEffect(() => {
    if (!mapReady || !mapRef.current) return undefined
    const map = mapRef.current

    const emitBounds = () => {
      if (typeof onBoundsChange !== 'function') return
      const bounds = map.getBounds()
      onBoundsChange({
        westLng: bounds.getWest(),
        southLat: bounds.getSouth(),
        eastLng: bounds.getEast(),
        northLat: bounds.getNorth(),
      })
    }

    const handleClick = (event) => {
      if (typeof onMapClick !== 'function') return
      onMapClick({ lat: event.lngLat.lat, lng: event.lngLat.lng })
    }

    map.on('moveend', emitBounds)
    map.on('click', handleClick)
    emitBounds()

    return () => {
      map.off('moveend', emitBounds)
      map.off('click', handleClick)
    }
  }, [mapReady, onBoundsChange, onMapClick])

  return (
    <div className="relative h-full w-full overflow-hidden bg-slate-100">
      <div ref={mapContainerRef} className="absolute inset-0 h-full w-full" />

      {!hasGeometry ? (
        <div className="absolute inset-x-6 top-6 z-10 rounded-md border border-slate-200 bg-white/95 px-4 py-3 text-sm text-slate-700 shadow-sm">
          {emptyMessage}
        </div>
      ) : null}

      {mapError ? (
        <div className="absolute inset-x-6 top-6 z-10 rounded-md border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 shadow-sm">
          {mapError}
        </div>
      ) : null}

      {coordinateList.length ? (
        <div className="absolute right-3 top-3 max-w-[320px] space-y-1 rounded-md border border-slate-200 bg-white/95 px-3 py-2 text-[11px] text-slate-700 shadow-sm">
          <p className="font-semibold uppercase tracking-wide text-slate-500">Coordinates</p>
          {coordinateList.map((item) => (
            <p key={item.id}>
              <span className="font-semibold">{item.label}:</span> {item.lat.toFixed(5)}, {item.lng.toFixed(5)}
            </p>
          ))}
        </div>
      ) : null}

      <div className="absolute bottom-3 left-3 rounded-full bg-white/90 px-3 py-1 text-[11px] text-slate-600 shadow-sm">
        Interactive map + coordinates
      </div>
    </div>
  )
}
