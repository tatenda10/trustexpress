import { useEffect, useMemo, useState } from 'react'
import axios from 'axios'
import BASE_URL from '../context/Api'
import { useAuth } from '../authcontext/AuthContext'
import GeoPlotMap from '../components/GeoPlotMap'

const WINDOWS = [
  { value: '1h', label: 'Last hour' },
  { value: '6h', label: 'Last 6 hours' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
]

const MARKETS = [
  { value: 'all', label: 'All markets' },
  { value: 'ZW', label: 'Zimbabwe' },
  { value: 'ZA', label: 'South Africa' },
]

function formatTime(value) {
  if (!value) return 'Not refreshed yet'
  return `Updated ${new Date(value).toLocaleString()}`
}

function demandTone(level) {
  if (level === 'very_high') return { label: 'Very high', className: 'bg-red-50 text-red-700 ring-red-200', color: '#dc2626' }
  if (level === 'high') return { label: 'High', className: 'bg-orange-50 text-orange-700 ring-orange-200', color: '#f97316' }
  if (level === 'moderate') return { label: 'Moderate', className: 'bg-yellow-50 text-yellow-700 ring-yellow-200', color: '#eab308' }
  return { label: 'Low', className: 'bg-blue-50 text-blue-700 ring-blue-200', color: '#2563eb' }
}

function SummaryCard({ label, value, helper }) {
  return (
    <article className="border border-slate-300 bg-white p-4">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-slate-950">{Number(value || 0).toLocaleString()}</p>
      <p className="mt-1 text-xs text-slate-500">{helper}</p>
    </article>
  )
}

export default function DemandHeatMapPage() {
  const { token } = useAuth()
  const [windowKey, setWindowKey] = useState('24h')
  const [market, setMarket] = useState('all')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedPointId, setSelectedPointId] = useState('')

  useEffect(() => {
    let active = true

    const load = async () => {
      if (!token) return
      try {
        const response = await axios.get(`${BASE_URL}/api/admin/rides/demand-heatmap`, {
          headers: { Authorization: `Bearer ${token}` },
          params: { window: windowKey, market },
        })
        if (!active) return
        setData(response.data || null)
        setError('')
      } catch (requestError) {
        if (!active) return
        setError(requestError?.response?.data?.error || requestError?.message || 'Failed to load demand heat map')
      } finally {
        if (active) setLoading(false)
      }
    }

    setLoading(true)
    load()
    const interval = setInterval(load, 60_000)
    return () => {
      active = false
      clearInterval(interval)
    }
  }, [market, token, windowKey])

  const points = useMemo(() => Array.isArray(data?.points) ? data.points : [], [data?.points])
  const topAreas = useMemo(() => Array.isArray(data?.topAreas) ? data.topAreas : [], [data?.topAreas])
  const selectedPoint = points.find((point) => point.id === selectedPointId) || null

  const hotspotMarkers = useMemo(() => topAreas.slice(0, 8).map((point) => {
    const tone = demandTone(point.level)
    return {
      id: `hotspot-${point.id}`,
      lat: point.lat,
      lng: point.lng,
      color: tone.color,
      size: 12 + Math.min(Number(point.requests || 0), 12),
      title: `${point.label}: ${point.requests} requests`,
      selected: selectedPointId === point.id,
      onClick: () => setSelectedPointId(point.id),
    }
  }), [selectedPointId, topAreas])

  const summary = data?.summary || {}
  const completionRate = Number(summary.totalRequests || 0) > 0
    ? Math.round((Number(summary.totalCompleted || 0) / Number(summary.totalRequests || 1)) * 100)
    : 0

  return (
    <section className="space-y-4">
      <header className="border border-slate-300 bg-white px-5 py-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="text-base font-semibold text-slate-950">Demand Heat Map</h1>
            <p className="mt-1 max-w-3xl text-sm text-slate-600">
              See where passengers request rides most often. Red areas show the highest pickup demand; blue areas show lower demand.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <label className="space-y-1 text-xs font-medium text-slate-600">
              <span className="block">Market</span>
              <select
                value={market}
                onChange={(event) => setMarket(event.target.value)}
                className="h-10 min-w-40 border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-indigo-500"
              >
                {MARKETS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-600">
              <span className="block">Time range</span>
              <select
                value={windowKey}
                onChange={(event) => setWindowKey(event.target.value)}
                className="h-10 min-w-40 border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-indigo-500"
              >
                {WINDOWS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
          </div>
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <SummaryCard label="Ride requests" value={summary.totalRequests} helper="Pickup requests in this period" />
        <SummaryCard label="High-demand areas" value={summary.hotspotCount} helper="Orange and red map zones" />
        <SummaryCard label="Unfulfilled" value={summary.totalUnfulfilled} helper="Cancelled, expired or unmatched" />
        <SummaryCard label="Completed" value={summary.totalCompleted} helper={`${completionRate}% completion rate`} />
        <SummaryCard label="Mapped areas" value={summary.mappedAreas} helper="Demand cells with coordinates" />
      </div>

      {error ? <div className="border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div> : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.65fr)_minmax(320px,0.75fr)]">
        <article className="overflow-hidden border border-slate-300 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-300 px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Pickup Demand</h2>
              <p className="text-xs text-slate-500">{loading ? 'Loading demand data...' : formatTime(data?.generatedAt)}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
              <span className="h-3 w-3 rounded-full bg-blue-600" /> Low
              <span className="h-3 w-3 rounded-full bg-emerald-500" /> Moderate
              <span className="h-3 w-3 rounded-full bg-yellow-400" /> Busy
              <span className="h-3 w-3 rounded-full bg-orange-500" /> High
              <span className="h-3 w-3 rounded-full bg-red-600" /> Very high
            </div>
          </div>
          <div className="relative h-[640px] bg-slate-100">
            <GeoPlotMap
              bounds={data?.bounds || null}
              heatPoints={points.map((point) => ({ ...point, weight: point.intensity, count: point.requests }))}
              markers={hotspotMarkers}
              emptyMessage={loading ? 'Loading demand locations...' : 'No ride requests with pickup coordinates were found for this period.'}
            />

            {selectedPoint ? (
              <div className="absolute bottom-4 left-4 z-10 w-[min(340px,calc(100%-2rem))] border border-slate-200 bg-white/95 p-4 text-sm shadow-lg">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-slate-950">{selectedPoint.label}</p>
                    <p className="mt-1 text-xs text-slate-500">{selectedPoint.countryCode} · {selectedPoint.lat}, {selectedPoint.lng}</p>
                  </div>
                  <button type="button" onClick={() => setSelectedPointId('')} className="text-slate-400 hover:text-slate-700">×</button>
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                  <div className="bg-slate-50 p-2"><p className="text-lg font-semibold">{selectedPoint.requests}</p><p className="text-[10px] uppercase text-slate-500">Requests</p></div>
                  <div className="bg-slate-50 p-2"><p className="text-lg font-semibold">{selectedPoint.completed}</p><p className="text-[10px] uppercase text-slate-500">Completed</p></div>
                  <div className="bg-slate-50 p-2"><p className="text-lg font-semibold">{selectedPoint.unfulfilled}</p><p className="text-[10px] uppercase text-slate-500">Unfulfilled</p></div>
                </div>
              </div>
            ) : null}
          </div>
        </article>

        <article className="overflow-hidden border border-slate-300 bg-white">
          <div className="border-b border-slate-300 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Top Demand Areas</h2>
            <p className="mt-1 text-xs text-slate-500">Ranked by passenger pickup requests.</p>
          </div>
          <div className="max-h-[640px] overflow-y-auto">
            {loading ? (
              <p className="px-4 py-8 text-center text-sm text-slate-500">Loading hotspots...</p>
            ) : topAreas.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-slate-500">No demand data for this period.</p>
            ) : (
              <ol className="divide-y divide-slate-200">
                {topAreas.map((point, index) => {
                  const tone = demandTone(point.level)
                  return (
                    <li key={point.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedPointId(point.id)}
                        className={`w-full px-4 py-3 text-left transition hover:bg-slate-50 ${selectedPointId === point.id ? 'bg-slate-50' : ''}`}
                      >
                        <div className="flex items-start gap-3">
                          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-900 text-xs font-semibold text-white">{index + 1}</span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-start justify-between gap-2">
                              <p className="truncate text-sm font-semibold text-slate-900">{point.label}</p>
                              <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ring-1 ${tone.className}`}>{tone.label}</span>
                            </div>
                            <p className="mt-1 text-xs text-slate-500">{point.countryCode} · {point.requests} requests</p>
                            <div className="mt-2 flex gap-3 text-[11px] text-slate-600">
                              <span>{point.completed} completed</span>
                              <span>{point.unfulfilled} unfulfilled</span>
                            </div>
                          </div>
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ol>
            )}
          </div>
        </article>
      </div>
    </section>
  )
}
