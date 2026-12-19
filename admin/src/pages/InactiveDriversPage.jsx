import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import axios from 'axios'
import { useAuth } from '../authcontext/AuthContext'
import BASE_URL from '../context/Api'

function formatDate(value, includeTime = false) {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return includeTime
    ? date.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

function statusClass(status) {
  if (status === 'approved') return 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
  if (status === 'rejected') return 'bg-rose-50 text-rose-700 ring-1 ring-rose-200'
  if (status === 'pending') return 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
  return 'bg-slate-100 text-slate-700 ring-1 ring-slate-200'
}

function displayStatus(status) {
  return String(status || 'not_submitted').replaceAll('_', ' ')
}

export default function InactiveDriversPage() {
  const navigate = useNavigate()
  const { token } = useAuth()
  const [drivers, setDrivers] = useState([])
  const [summary, setSummary] = useState({ total: 0, neverLoggedIn: 0, previouslyLoggedIn: 0, approved: 0 })
  const [days, setDays] = useState(30)
  const [countryCode, setCountryCode] = useState('ALL')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const loadDrivers = async () => {
    if (!token) return
    setLoading(true)
    setError('')
    try {
      const { data } = await axios.get(`${BASE_URL}/api/admin/drivers/inactive`, {
        headers: { Authorization: `Bearer ${token}` },
        params: {
          days,
          countryCode,
          search: search || undefined,
          page,
          pageSize: 50,
        },
      })
      setDrivers(Array.isArray(data?.drivers) ? data.drivers : [])
      setSummary(data?.summary || { total: 0, neverLoggedIn: 0, previouslyLoggedIn: 0, approved: 0 })
      setTotalPages(Number(data?.totalPages || 1))
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Failed to load inactive drivers')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadDrivers()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, days, countryCode, search, page])

  const openDriver = (driver) => {
    navigate(`/dashboard/drivers/${encodeURIComponent(driver.id)}`, {
      state: { driver, returnTo: '/dashboard/drivers-inactive' },
    })
  }

  return (
    <section className="space-y-3">
      <div className="border border-slate-300 bg-white px-4 py-3">
        <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-slate-500">Users / Drivers / Inactive</p>
        <div className="mt-1 flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Inactive Drivers</h1>
            <p className="text-xs text-slate-500">Drivers who have never logged in or whose last login was more than {days} days ago.</p>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ['Total', summary.total, 'text-slate-900'],
              ['Never logged in', summary.neverLoggedIn, 'text-rose-700'],
              [`Over ${days} days`, summary.previouslyLoggedIn, 'text-amber-700'],
              ['Approved', summary.approved, 'text-emerald-700'],
            ].map(([label, value, color]) => (
              <div key={label} className="min-w-[120px] border border-slate-200 bg-slate-50 px-3 py-2">
                <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-slate-500">{label}</p>
                <p className={`mt-1 text-lg font-semibold ${color}`}>{Number(value || 0)}</p>
              </div>
            ))}
          </div>
        </div>
      </div>

      {error ? <div className="border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{error}</div> : null}

      <div className="border border-slate-300 bg-white px-4 py-3">
        <div className="grid gap-2 lg:grid-cols-[minmax(0,1fr)_140px_160px_100px]">
          <input
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                setSearch(searchInput.trim())
                setPage(1)
              }
            }}
            placeholder="Search name, email, phone or driver ID..."
            className="h-10 border border-slate-300 bg-white px-3 text-xs outline-none focus:border-indigo-500"
          />
          <select
            value={days}
            onChange={(event) => {
              setDays(Number(event.target.value))
              setPage(1)
            }}
            className="h-10 border border-slate-300 bg-white px-3 text-xs"
          >
            <option value={30}>30 days</option>
            <option value={60}>60 days</option>
            <option value={90}>90 days</option>
            <option value={180}>180 days</option>
          </select>
          <select
            value={countryCode}
            onChange={(event) => {
              setCountryCode(event.target.value)
              setPage(1)
            }}
            className="h-10 border border-slate-300 bg-white px-3 text-xs"
          >
            <option value="ALL">All markets</option>
            <option value="ZW">Zimbabwe</option>
            <option value="ZA">South Africa</option>
          </select>
          <button
            type="button"
            onClick={() => {
              setSearch(searchInput.trim())
              setPage(1)
            }}
            className="h-10 bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Search
          </button>
        </div>
      </div>

      <div className="overflow-x-auto border border-slate-300 bg-white">
        <table className="min-w-[1180px] w-full text-left text-xs">
          <thead className="bg-slate-900 text-white">
            <tr>
              <th className="px-4 py-3">Driver</th>
              <th className="px-4 py-3">Phone</th>
              <th className="px-4 py-3">Market</th>
              <th className="px-4 py-3">Profile</th>
              <th className="px-4 py-3">Vehicle</th>
              <th className="px-4 py-3">Joined</th>
              <th className="px-4 py-3">Last login</th>
              <th className="px-4 py-3">Inactive</th>
              <th className="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {loading ? (
              <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-500">Loading inactive drivers...</td></tr>
            ) : drivers.length === 0 ? (
              <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-500">No inactive drivers found.</td></tr>
            ) : drivers.map((driver) => (
              <tr key={driver.id} className="hover:bg-slate-50">
                <td className="px-4 py-3">
                  <p className="font-semibold text-slate-900">{driver.fullName || driver.email || 'Unknown driver'}</p>
                  <p className="mt-0.5 text-[11px] text-slate-500">{driver.email || '-'}</p>
                  <p className="mt-0.5 break-all text-[10px] text-slate-400">{driver.id}</p>
                </td>
                <td className="whitespace-nowrap px-4 py-3 font-medium text-slate-800">{driver.phoneNumber || '-'}</td>
                <td className="px-4 py-3">{driver.registrationCountryCode === 'ZA' ? 'South Africa' : 'Zimbabwe'}</td>
                <td className="px-4 py-3">
                  <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${statusClass(driver.profileStatus)}`}>
                    {displayStatus(driver.profileStatus)}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${statusClass(driver.vehicleStatus)}`}>
                    {displayStatus(driver.vehicleStatus)}
                  </span>
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-slate-600">{formatDate(driver.joinedAt)}</td>
                <td className="whitespace-nowrap px-4 py-3 text-slate-600">
                  {driver.lastSignInAt ? formatDate(driver.lastSignInAt, true) : 'Never'}
                </td>
                <td className="whitespace-nowrap px-4 py-3 font-semibold text-amber-700">
                  {driver.inactiveDays === null ? 'Never logged in' : `${driver.inactiveDays} days`}
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => openDriver(driver)}
                    className="rounded-md border border-slate-300 px-3 py-2 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                  >
                    View driver
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between border border-slate-300 bg-white px-4 py-3 text-xs">
        <span className="text-slate-500">Page {page} of {totalPages}</span>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={page <= 1 || loading}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            className="rounded-md border border-slate-300 px-3 py-2 font-semibold text-slate-700 disabled:opacity-40"
          >
            Previous
          </button>
          <button
            type="button"
            disabled={page >= totalPages || loading}
            onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
            className="rounded-md border border-slate-300 px-3 py-2 font-semibold text-slate-700 disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </div>
    </section>
  )
}
