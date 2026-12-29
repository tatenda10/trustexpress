import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import axios from 'axios'
import { useAuth } from '../authcontext/AuthContext'
import BASE_URL from '../context/Api'
import { resolveMediaUrl } from '../utils/media'
import UserAccountCard from '../components/UserAccountCard'

const ADMIN_DOCUMENT_FILE_FIELDS = ['nationalIdFront', 'nationalIdBack', 'driverLicence', 'selfie', 'selfieWithIdCard']
const ADMIN_DOCUMENT_TEXT_FIELDS = ['nationalIdNumber', 'driverLicenceNumber', 'dateOfBirth', 'driverLicenceExpiresAt']
const MAX_ADMIN_DOCUMENT_FILE_BYTES = 25 * 1024 * 1024
const MAX_ADMIN_DOCUMENT_FILE_MB = MAX_ADMIN_DOCUMENT_FILE_BYTES / 1024 / 1024
const ADMIN_IMAGE_COMPRESS_THRESHOLD_BYTES = 900 * 1024
const ADMIN_IMAGE_COMPRESS_TARGET_BYTES = 700 * 1024
const ADMIN_IMAGE_MAX_DIMENSION = 1400
const DRIVER_DEACTIVATION_REASONS = [
  'Negative wallet balance for more than 10 days.',
  'Inactive account for 90 days.',
  'Submitted wrong documents or information.',
  'Other',
]

function formatBytes(bytes) {
  const value = Number(bytes || 0)
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`
  if (value >= 1024) return `${Math.round(value / 1024)}KB`
  return `${value}B`
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error(`Could not read ${file.name || 'image file'}`))
    }
    image.src = url
  })
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('Could not compress image'))
    }, 'image/jpeg', quality)
  })
}

async function compressAdminDocumentImage(file) {
  if (!(file instanceof File) || !file.type?.startsWith('image/') || file.size <= ADMIN_IMAGE_COMPRESS_THRESHOLD_BYTES) {
    return file
  }

  const image = await loadImageFromFile(file)
  const largestSide = Math.max(image.width || 1, image.height || 1)
  const scale = Math.min(1, ADMIN_IMAGE_MAX_DIMENSION / largestSide)
  const width = Math.max(1, Math.round((image.width || 1) * scale))
  const height = Math.max(1, Math.round((image.height || 1) * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return file
  context.drawImage(image, 0, 0, width, height)

  let bestBlob = null
  for (const quality of [0.82, 0.74, 0.66, 0.58, 0.5]) {
    const blob = await canvasToBlob(canvas, quality)
    bestBlob = blob
    if (blob.size <= ADMIN_IMAGE_COMPRESS_TARGET_BYTES) break
  }

  if (!bestBlob || bestBlob.size >= file.size) return file
  const safeName = String(file.name || 'document.jpg').replace(/\.[^.]+$/, '') || 'document'
  return new File([bestBlob], `${safeName}.jpg`, {
    type: 'image/jpeg',
    lastModified: Date.now(),
  })
}

function Field({ label, value }) {
  return (
    <div className="border border-slate-200 bg-slate-50 px-3 py-2">
      <p className="text-[11px] uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-sm font-medium text-slate-800">{value || '-'}</p>
    </div>
  )
}

function HeaderField({ label, value }) {
  return (
    <div className="min-w-[140px]">
      <p className="text-[11px] uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-sm font-medium text-slate-800">{value || '-'}</p>
    </div>
  )
}

function AssessmentBadge({ passed, children }) {
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${passed ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200' : 'bg-rose-50 text-rose-700 ring-1 ring-rose-200'}`}>
      {children}
    </span>
  )
}

function formatDateTime(value) {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatDate(value) {
  if (!value) return '-'
  const raw = String(value).trim()
  const isoDay = raw.match(/^(\d{4}-\d{2}-\d{2})/)?.[1]
  const date = new Date(isoDay ? `${isoDay}T00:00:00Z` : raw)
  if (Number.isNaN(date.getTime())) return raw
  return date.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function formatWalletMoney(wallet) {
  if (!wallet) return '-'
  const currency = String(wallet.currency || 'USD').toUpperCase()
  const amount = Number(wallet.availableBalance || 0)
  return `${currency} ${amount.toFixed(2)}`
}

function getDriverDisplayName(driver) {
  const fullName = driver?.fullName || [driver?.firstName, driver?.lastName].filter(Boolean).join(' ').trim()
  return fullName || driver?.email || driver?.id || 'Driver'
}

function getInitials(driver) {
  const name = getDriverDisplayName(driver)
  return (
    name
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || '')
      .join('') || 'D'
  )
}

function docItems(driver) {
  const profileDocs = driver?.profileDocs || {}
  const vehicleDocs = driver?.vehicleDocs || {}
  const carPhotoUrls = Array.isArray(vehicleDocs.carPhotoUrls) ? vehicleDocs.carPhotoUrls.filter(Boolean) : []

  const carPhotos = carPhotoUrls.map((url, index) => ({
    label: `Car Photo ${index + 1}`,
    url: resolveMediaUrl(url),
    type: 'vehicle',
  }))

  return [
    { label: 'National ID Front', url: resolveMediaUrl(profileDocs.nationalIdFrontUrl), type: 'identity' },
    { label: 'National ID Back', url: resolveMediaUrl(profileDocs.nationalIdBackUrl), type: 'identity' },
    { label: 'Driver License', url: resolveMediaUrl(profileDocs.driverLicenceUrl), type: 'identity' },
    { label: 'Selfie', url: resolveMediaUrl(profileDocs.selfieUrl), type: 'identity' },
    { label: 'Selfie with ID', url: resolveMediaUrl(profileDocs.selfieWithIdCardUrl), type: 'identity' },
    ...carPhotos,
    { label: 'Vehicle Registration', url: resolveMediaUrl(vehicleDocs.vehicleRegistrationUrl), type: 'vehicle' },
    { label: 'Vehicle Registration Book', url: resolveMediaUrl(vehicleDocs.vehicleRegistrationBookUrl), type: 'vehicle' },
    { label: 'Insurance', url: resolveMediaUrl(vehicleDocs.insuranceUrl), type: 'vehicle' },
    { label: 'Zinara', url: resolveMediaUrl(vehicleDocs.zinaraUrl), type: 'vehicle' },
  ].filter((item) => !!item.url)
}

function StarRating({ value }) {
  return (
    <div className="flex items-center gap-1">
      {[1, 2, 3, 4, 5].map((star) => (
        <svg key={star} viewBox="0 0 20 20" width="14" height="14" fill={star <= Number(value || 0) ? '#f59e0b' : '#cbd5e1'} aria-hidden="true">
          <path d="m10 1.7 2.5 5.1 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8L10 1.7Z" />
        </svg>
      ))}
    </div>
  )
}

export default function DriverDetailsPage() {
  const navigate = useNavigate()
  const { token, can } = useAuth()
  const { driverId } = useParams()
  const location = useLocation()
  const [activeTab, setActiveTab] = useState('profile')
  const [loading, setLoading] = useState(false)
  const [settingDisplayPhoto, setSettingDisplayPhoto] = useState(false)
  const [warning, setWarning] = useState('')
  const [driver, setDriver] = useState(location.state?.driver || null)
  const returnTo = location.state?.returnTo || (driver?.registrationCountryCode === 'ZA' ? '/dashboard/drivers/sa' : '/dashboard/drivers/zim')
  const [carPhotoIndex, setCarPhotoIndex] = useState(0)
  const [manualDocsSubmitting, setManualDocsSubmitting] = useState(false)
  const [manualDocsMessage, setManualDocsMessage] = useState('')
  const [manualDocsFormKey, setManualDocsFormKey] = useState(0)
  const [accountActionSaving, setAccountActionSaving] = useState(false)
  const [accountActionMessage, setAccountActionMessage] = useState('')
  const [deactivationReasonOption, setDeactivationReasonOption] = useState('')
  const [customDeactivationReason, setCustomDeactivationReason] = useState('')

  const loadDriver = async () => {
    setLoading(true)
    setWarning('')
    try {
      const { data } = await axios.get(`${BASE_URL}/api/admin/drivers/${driverId}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })
      setDriver(data.driver || null)
    } catch (err) {
      const apiError = err?.response?.data?.error
      setWarning(apiError || err?.message || 'Unable to refresh latest details')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadDriver()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driverId, token])

  const documents = useMemo(() => docItems(driver), [driver])
  const carPhotoEntries = useMemo(() => {
    const vehicleDocs = driver?.vehicleDocs || {}
    const raw = [
      vehicleDocs.carPhotoFrontUrl,
      vehicleDocs.carPhotoRearUrl,
      ...(Array.isArray(vehicleDocs.carPhotoUrls) ? vehicleDocs.carPhotoUrls : []),
    ]
      .map((url) => String(url || '').trim())
      .filter(Boolean)
    const unique = []
    raw.forEach((url) => {
      if (!unique.some((item) => item === url)) unique.push(url)
    })
    return unique.map((url) => ({
      rawUrl: url,
      displayUrl: resolveMediaUrl(url),
    }))
  }, [driver])

  const deactivateDriver = async () => {
    const reason = deactivationReasonOption === 'Other'
      ? customDeactivationReason.trim()
      : deactivationReasonOption.trim()
    if (!reason) {
      setWarning('Choose or enter a deactivation reason.')
      return
    }

    setAccountActionSaving(true)
    setWarning('')
    setAccountActionMessage('')
    try {
      await axios.post(
        `${BASE_URL}/api/admin/account-restrictions`,
        {
          userId: driver.id,
          userRole: 'driver',
          scope: 'go_online',
          duration: 'permanent',
          reason,
        },
        { headers: { Authorization: `Bearer ${token}` } },
      )
      setAccountActionMessage('Driver deactivated and taken offline. They can still sign in, but cannot go online.')
      setDeactivationReasonOption('')
      setCustomDeactivationReason('')
      await loadDriver()
    } catch (err) {
      setWarning(err?.response?.data?.error || err?.message || 'Could not deactivate driver.')
    } finally {
      setAccountActionSaving(false)
    }
  }

  const reactivateDriver = async () => {
    const restrictions = (Array.isArray(driver?.activeRestrictions) ? driver.activeRestrictions : [])
      .filter((restriction) => restriction.scope === 'go_online')
    if (!restrictions.length) return

    setAccountActionSaving(true)
    setWarning('')
    setAccountActionMessage('')
    try {
      await Promise.all(restrictions.map((restriction) => axios.patch(
        `${BASE_URL}/api/admin/account-restrictions/${restriction.id}/lift`,
        { reason: 'Driver account reactivated by admin.' },
        { headers: { Authorization: `Bearer ${token}` } },
      )))
      setAccountActionMessage('Driver reactivated. They may go online again.')
      await loadDriver()
    } catch (err) {
      setWarning(err?.response?.data?.error || err?.message || 'Could not reactivate driver.')
    } finally {
      setAccountActionSaving(false)
    }
  }
  const carPhotoUrls = useMemo(
    () => carPhotoEntries.map((item) => item.displayUrl).filter(Boolean),
    [carPhotoEntries]
  )
  const displayPhotoRawUrl = String(driver?.vehicleDocs?.carPhotoFrontUrl || '').trim()
  const currentCarPhoto = carPhotoEntries[carPhotoIndex] || null
  const isCurrentDisplayPhoto = Boolean(
    currentCarPhoto?.rawUrl && displayPhotoRawUrl && currentCarPhoto.rawUrl === displayPhotoRawUrl
  )
  const canSetDisplayPhoto = typeof can === 'function' ? can('verification.review') : false
  const canUploadProfileDocuments = typeof can === 'function' ? can('verification.review') : false

  const setAsDisplayPhoto = async () => {
    if (!currentCarPhoto?.rawUrl || isCurrentDisplayPhoto) return
    setSettingDisplayPhoto(true)
    setWarning('')
    try {
      const { data } = await axios.patch(
        `${BASE_URL}/api/admin/drivers/${driverId}/vehicle-display-photo`,
        { photoUrl: currentCarPhoto.rawUrl },
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
      )
      setDriver((current) => ({
        ...(current || {}),
        vehicleDocs: {
          ...(current?.vehicleDocs || {}),
          ...(data.vehicleDocs || {}),
        },
      }))
      setCarPhotoIndex(0)
    } catch (err) {
      setWarning(err?.response?.data?.error || err?.message || 'Failed to set display photo')
    } finally {
      setSettingDisplayPhoto(false)
    }
  }

  const submitManualProfileDocuments = async (event) => {
    event.preventDefault()
    const form = event.currentTarget
    const formData = new FormData(form)
    const hasFile = ADMIN_DOCUMENT_FILE_FIELDS.some((key) => {
      const file = formData.get(key)
      return file instanceof File && file.size > 0
    })
    const hasText = ADMIN_DOCUMENT_TEXT_FIELDS.some((key) => String(formData.get(key) || '').trim())
    const debugFiles = ADMIN_DOCUMENT_FILE_FIELDS.map((key) => {
      const file = formData.get(key)
      return {
        key,
        hasFile: file instanceof File && file.size > 0,
        name: file instanceof File ? file.name : '',
        size: file instanceof File ? file.size : 0,
        type: file instanceof File ? file.type : '',
      }
    })
    const oversizedFile = debugFiles.find((file) => file.hasFile && file.size > MAX_ADMIN_DOCUMENT_FILE_BYTES)
    const debugFields = Object.fromEntries(
      ADMIN_DOCUMENT_TEXT_FIELDS.map((key) => [key, String(formData.get(key) || '').trim()])
    )
    console.log('[DriverDetailsPage] admin profile documents submit:start', {
      driverId,
      hasFile,
      hasText,
      fields: debugFields,
      files: debugFiles,
    })

    if (!hasFile && !hasText) {
      setManualDocsMessage('Choose at least one file or enter an ID/licence number.')
      return
    }
    if (oversizedFile) {
      setManualDocsMessage(`${oversizedFile.name || oversizedFile.key} is too large. Maximum is ${MAX_ADMIN_DOCUMENT_FILE_MB} MiB per file.`)
      return
    }

    setManualDocsSubmitting(true)
    setManualDocsMessage(hasFile ? 'Preparing document upload…' : '')
    setWarning('')
    try {
      const compressedFiles = []
      for (const fieldName of ADMIN_DOCUMENT_FILE_FIELDS) {
        const file = formData.get(fieldName)
        if (!(file instanceof File) || file.size <= 0) continue
        const compressed = await compressAdminDocumentImage(file)
        if (compressed !== file) {
          formData.set(fieldName, compressed)
          compressedFiles.push({
            fieldName,
            name: file.name,
            originalSize: file.size,
            compressedSize: compressed.size,
          })
        }
      }
      const finalFiles = ADMIN_DOCUMENT_FILE_FIELDS.map((key) => {
        const file = formData.get(key)
        return {
          key,
          hasFile: file instanceof File && file.size > 0,
          name: file instanceof File ? file.name : '',
          size: file instanceof File ? file.size : 0,
          type: file instanceof File ? file.type : '',
        }
      })
      const totalUploadBytes = finalFiles.reduce((sum, file) => sum + Number(file.size || 0), 0)
      console.log('[DriverDetailsPage] admin profile documents upload:prepared', {
        driverId,
        compressedFiles,
        finalFiles,
        totalUploadBytes,
        totalUploadSize: formatBytes(totalUploadBytes),
      })
      setManualDocsMessage(hasFile ? `Uploading documents (${formatBytes(totalUploadBytes)})…` : '')
      const { data } = await axios.post(`${BASE_URL}/api/admin/drivers/${driverId}/documents`, formData, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })
      console.log('[DriverDetailsPage] admin profile documents submit:success', {
        driverId,
        data,
      })
      setDriver((current) => ({
        ...(current || {}),
        profileDocs: data.profileDocs || current?.profileDocs || null,
        profile: {
          ...(current?.profile || {}),
          status: data.profileStatus || current?.profile?.status || 'pending',
          hasDocuments: true,
          missingRequiredCount: data.complete ? 0 : current?.profile?.missingRequiredCount,
        },
      }))
      setManualDocsFormKey((value) => value + 1)
      setManualDocsMessage(
        data.complete
          ? 'Documents uploaded. Profile is ready for review.'
          : 'Saved partial documents. Upload the remaining required items before approval.'
      )
      await loadDriver()
    } catch (err) {
      const uploadUrl = `${BASE_URL}/api/admin/drivers/${driverId}/documents`
      const errorMessage = err?.response?.data?.error
        || (err?.response?.status ? `Upload failed with status ${err.response.status}` : '')
        || (err?.request ? `Network error reaching ${uploadUrl}. Check API URL, CORS, HTTPS, or proxy upload size.` : '')
        || err?.message
        || 'Failed to upload documents'
      console.error('[DriverDetailsPage] admin profile documents submit:error', {
        driverId,
        uploadUrl,
        message: err?.message || null,
        code: err?.code || null,
        status: err?.response?.status || null,
        data: err?.response?.data || null,
        hasResponse: !!err?.response,
        hasRequest: !!err?.request,
      })
      setManualDocsMessage(errorMessage)
    } finally {
      setManualDocsSubmitting(false)
    }
  }

  const trips = useMemo(() => (Array.isArray(driver?.trips) ? driver.trips : []), [driver])
  const reviews = useMemo(() => (Array.isArray(driver?.reviews) ? driver.reviews : []), [driver])
  const walletTransactions = useMemo(
    () => (Array.isArray(driver?.walletTransactions) ? driver.walletTransactions : []),
    [driver]
  )
  const averageRating = useMemo(() => {
    const rated = reviews.filter((review) => review.rating !== null)
    if (!rated.length) return null
    return rated.reduce((sum, review) => sum + Number(review.rating || 0), 0) / rated.length
  }, [reviews])
  const ratingPerformance = driver?.ratingPerformance || null
  const ratingEvents = useMemo(
    () => (Array.isArray(ratingPerformance?.events) ? ratingPerformance.events : []),
    [ratingPerformance]
  )

  useEffect(() => {
    setCarPhotoIndex(0)
  }, [carPhotoUrls.length])

  if (loading) {
    return <section className="border border-slate-300 bg-white p-6 text-sm text-slate-600">Loading driver details...</section>
  }

  if (!driver) {
    return <section className="border border-slate-300 bg-white p-6 text-sm text-slate-600">Driver not found.</section>
  }

  const sectionTabs = [
    { key: 'profile', label: 'Profile' },
    { key: 'wallet', label: 'Wallet' },
    { key: 'vehicle', label: 'Vehicle' },
    { key: 'documents', label: 'Documents' },
    { key: 'trips', label: 'Trips' },
    { key: 'reviews', label: 'Reviews' },
    { key: 'verification', label: 'Verification' },
  ]

  const lastAutomation = ratingPerformance?.lastEvent || null
  const lastAutomationLabel = lastAutomation
    ? `${String(lastAutomation.action || '').replace(/_/g, ' ')}${lastAutomation.avgRating != null ? ` · avg ${Number(lastAutomation.avgRating).toFixed(2)}` : ''}`
    : 'None yet'

  const activeRestrictions = Array.isArray(driver.activeRestrictions) ? driver.activeRestrictions : []
  const isDriverDeactivated = activeRestrictions.some((restriction) => restriction.scope === 'go_online')
  const canManageAccountRestrictions = can('account_restrictions.manage')
  const baseAccountStatus = driver.accountStatus || 'active'
  const accountStatusLabel = baseAccountStatus === 'active' && activeRestrictions.length
    ? `restricted (${activeRestrictions.map((restriction) => restriction.scopeLabel || restriction.scope).join(', ')})`
    : baseAccountStatus
  const accountStatusReasons = [
    driver.accountStatusReason,
    ...activeRestrictions.map((restriction) => restriction.reason),
  ].filter(Boolean)

  return (
    <section className="space-y-4">
      <header className="border border-slate-300 bg-white">
        <div className="flex flex-col gap-4 border-b border-slate-200 px-4 py-4 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => navigate(returnTo)}
              className="inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-500 hover:text-slate-800"
            >
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true">
                <path d="M15 6 9 12l6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Back To Drivers
            </button>
            <h1 className="mt-2 text-xl font-semibold text-slate-900">{getDriverDisplayName(driver)}</h1>
            <p className="text-xs text-slate-500">{driver.email || '-'}</p>

            <div className="mt-4 flex flex-wrap gap-x-8 gap-y-3">
              <HeaderField label="Phone" value={driver.phoneNumber || '-'} />
              <HeaderField label="Joined" value={formatDateTime(driver.createdAt)} />
              <HeaderField label="Account status" value={accountStatusLabel} />
              <HeaderField label="Approved tier" value={driver.vehicle?.vehicleTierName || '-'} />
              <HeaderField label="Available balance" value={formatWalletMoney(driver.wallet)} />
              <HeaderField label="Completed Trips" value={trips.filter((trip) => trip.status === 'completed').length} />
              <HeaderField label="Average Rating" value={averageRating ? `${averageRating.toFixed(1)} / 5` : 'No ratings yet'} />
              <HeaderField
                label={`Rolling avg (last ${ratingPerformance?.windowSize || 20})`}
                value={
                  ratingPerformance?.rollingAverage != null
                    ? `${Number(ratingPerformance.rollingAverage).toFixed(2)} · ${ratingPerformance.sampleSize || 0} ratings`
                    : 'Not enough ratings'
                }
              />
              <HeaderField label="Last automation" value={lastAutomationLabel} />
            </div>
          </div>

          <div className="flex h-24 w-24 items-center justify-center overflow-hidden rounded-sm border border-slate-200 bg-slate-50">
            {driver?.profileDocs?.selfieUrl ? (
              <img
                src={resolveMediaUrl(driver.profileDocs.selfieUrl)}
                alt={getDriverDisplayName(driver)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-slate-900 text-lg font-semibold text-white">
                {getInitials(driver)}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-5 px-4 py-2">
          {sectionTabs.map((tab) => {
            const active = activeTab === tab.key
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setActiveTab(tab.key)}
                className={`border-b-2 px-1 pb-2 text-xs font-semibold uppercase tracking-wide transition ${
                  active
                    ? 'border-indigo-600 text-indigo-700'
                    : 'border-transparent text-slate-500 hover:text-slate-800'
                }`}
              >
                {tab.label}
              </button>
            )
          })}
        </div>
      </header>

      {warning ? (
        <p className="border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">{warning}</p>
      ) : null}
      {accountActionMessage ? (
        <p className="border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{accountActionMessage}</p>
      ) : null}

      {activeTab === 'profile' ? (
        <section className="grid gap-3 border border-slate-300 bg-white p-4 md:grid-cols-2">
          {canManageAccountRestrictions ? (
            <div className="md:col-span-2 border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
                <div className="max-w-2xl">
                  <h2 className="text-sm font-semibold text-slate-900">Driver account access</h2>
                  <p className="mt-1 text-xs text-slate-600">
                    Deactivation takes the driver offline and prevents them from going online. They can still sign in and access their account.
                  </p>
                </div>
                {isDriverDeactivated ? (
                  <button
                    type="button"
                    disabled={accountActionSaving}
                    onClick={reactivateDriver}
                    className="h-10 rounded-md bg-emerald-600 px-5 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    {accountActionSaving ? 'Reactivating...' : 'Reactivate driver'}
                  </button>
                ) : null}
              </div>

              {!isDriverDeactivated ? (
                <div className="mt-4 grid gap-3 lg:grid-cols-[minmax(260px,1fr)_minmax(260px,1fr)_auto] lg:items-end">
                  <label className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Deactivation reason
                    <select
                      value={deactivationReasonOption}
                      onChange={(event) => setDeactivationReasonOption(event.target.value)}
                      className="mt-1 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-xs normal-case tracking-normal text-slate-800 outline-none focus:border-indigo-500"
                    >
                      <option value="">Choose a reason</option>
                      {DRIVER_DEACTIVATION_REASONS.map((reason) => (
                        <option key={reason} value={reason}>{reason}</option>
                      ))}
                    </select>
                  </label>
                  {deactivationReasonOption === 'Other' ? (
                    <label className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                      Custom reason
                      <input
                        value={customDeactivationReason}
                        onChange={(event) => setCustomDeactivationReason(event.target.value)}
                        placeholder="Explain why this account is being deactivated"
                        className="mt-1 h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-xs normal-case tracking-normal text-slate-800 outline-none focus:border-indigo-500"
                      />
                    </label>
                  ) : <div />}
                  <button
                    type="button"
                    disabled={accountActionSaving || !deactivationReasonOption}
                    onClick={deactivateDriver}
                    className="h-10 rounded-md bg-rose-600 px-5 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    {accountActionSaving ? 'Deactivating...' : 'Deactivate driver'}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          <Field label="Driver ID" value={driver.id} />
          <Field label="First Name" value={driver.firstName || '-'} />
          <Field label="Last Name" value={driver.lastName || '-'} />
          <Field label="Email" value={driver.email} />
          <Field label="Phone" value={driver.phoneNumber} />
          <Field label="Market" value={driver.registrationCountryCode === 'ZA' ? 'South Africa' : 'Zimbabwe'} />
          <Field label="Phone Verified" value={driver.phoneVerified ? 'Yes' : 'No'} />
          <Field label="Account status" value={accountStatusLabel} />
          <Field label="Block / restriction reason" value={accountStatusReasons.join(' · ') || '-'} />
          <Field label="Approved tier" value={driver.vehicle?.vehicleTierName || '-'} />
          <Field
            label="Rolling rating avg"
            value={
              ratingPerformance?.rollingAverage != null
                ? `${Number(ratingPerformance.rollingAverage).toFixed(2)} / 5 (${ratingPerformance.sampleSize || 0} of last ${ratingPerformance.windowSize || 20})`
                : 'Not enough ratings yet'
            }
          />
          <Field label="Rating restriction reason" value={driver.ratingRestrictionReason || '-'} />
          <Field label="Available balance" value={formatWalletMoney(driver.wallet)} />
          <Field
            label="Wallet status"
            value={
              !driver.wallet
                ? '-'
                : !driver.wallet.paymentsEnabled
                  ? 'Payments off'
                  : driver.wallet.sufficientBalance
                    ? 'OK for ride requests'
                    : 'Below minimum'
            }
          />
          <Field
            label="Minimum required"
            value={
              driver.wallet
                ? `${String(driver.wallet.currency || 'USD').toUpperCase()} ${Number(driver.wallet.minimumRequiredBalance || 0).toFixed(2)}`
                : '-'
            }
          />
          <Field label="EcoCash Number" value={driver.profile?.ecocashNumber || '-'} />
          <Field label="EcoCash Registered Name" value={driver.profile?.ecocashRegisteredName || '-'} />
          <Field label="Smile Cash Mobile" value={driver.profile?.smileCashMobile || '-'} />
          <Field label="Smile Cash Status" value={driver.profile?.smileCashStatus || '-'} />
          <Field label="Date of Birth" value={formatDate(driver.profile?.dateOfBirth || driver?.profileDocs?.dateOfBirth)} />
          <Field label="Licence Expiration" value={formatDate(driver?.profileDocs?.driverLicenceExpiresAt)} />
          <Field label="Gender" value={driver.profile?.gender || '-'} />
          <Field label="Joined" value={formatDateTime(driver.createdAt)} />
          <Field label="National ID Number" value={driver?.profileDocs?.nationalIdNumber || '-'} />
          <Field label="Driver Licence Number" value={driver?.profileDocs?.driverLicenceNumber || '-'} />
          <Field
            label="Referred By Agent"
            value={
              driver?.referral?.agent?.fullName
                ? `${driver.referral.agent.fullName}${driver.referral.agent.employeeCode ? ` (${driver.referral.agent.employeeCode})` : ''}`
                : 'Direct signup'
            }
          />
          <Field label="Referral Source" value={driver?.referral?.source || '-'} />
          {ratingEvents.length ? (
            <div className="md:col-span-2 border border-slate-200 bg-white">
              <div className="border-b border-slate-200 px-3 py-2">
                <p className="text-[11px] uppercase tracking-wide text-slate-500">Rating automation events</p>
              </div>
              <div className="divide-y divide-slate-100">
                {ratingEvents.slice(0, 8).map((event) => (
                  <div key={event.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm text-slate-700">
                    <span className="font-medium capitalize">{String(event.action || '').replace(/_/g, ' ')}</span>
                    <span className="text-xs text-slate-500">
                      {event.avgRating != null ? `avg ${Number(event.avgRating).toFixed(2)} · ` : ''}
                      {event.fromTier || event.toTier
                        ? `${event.fromTier || '-'} → ${event.toTier || '-'}`
                        : event.fromStatus || event.toStatus
                          ? `${event.fromStatus || '-'} → ${event.toStatus || '-'}`
                          : ''}
                      {event.createdAt ? ` · ${formatDateTime(event.createdAt)}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <div className="md:col-span-2">
            <UserAccountCard
              userId={driver.id}
              token={token}
              canManage={can('drivers.manage')}
              onUpdated={(account) =>
                account &&
                setDriver((current) => ({
                  ...current,
                  firstName: account.firstName,
                  lastName: account.lastName,
                  email: account.email,
                  phoneNumber: account.phoneNumber,
                  phoneVerified: account.phoneVerified,
                }))
              }
            />
          </div>
        </section>
      ) : null}

      {activeTab === 'wallet' ? (
        <section className="space-y-4 border border-slate-300 bg-white p-4">
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Available balance" value={formatWalletMoney(driver.wallet)} />
            <Field
              label="Total credits"
              value={
                driver.walletSummary
                  ? `${String(driver.wallet?.currency || 'USD').toUpperCase()} ${Number(driver.walletSummary.totalCredits || 0).toFixed(2)}`
                  : '-'
              }
            />
            <Field
              label="Total debits"
              value={
                driver.walletSummary
                  ? `${String(driver.wallet?.currency || 'USD').toUpperCase()} ${Number(driver.walletSummary.totalDebits || 0).toFixed(2)}`
                  : '-'
              }
            />
          </div>

          <div className="overflow-x-auto border border-slate-200">
            <table className="min-w-full border-collapse text-xs">
              <thead>
                <tr className="bg-slate-900 text-left text-[11px] uppercase tracking-wide text-slate-200">
                  <th className="px-3 py-2 font-semibold">When</th>
                  <th className="px-3 py-2 font-semibold">Type</th>
                  <th className="px-3 py-2 font-semibold">Amount</th>
                  <th className="px-3 py-2 font-semibold">Balance after</th>
                  <th className="px-3 py-2 font-semibold">Note</th>
                </tr>
              </thead>
              <tbody>
                {walletTransactions.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-slate-500">No wallet transactions yet.</td>
                  </tr>
                ) : (
                  walletTransactions.map((tx) => {
                    const isPromoDebit = tx.transactionType === 'promo_commission_debit';
                    const currency = String(tx.currency || driver.wallet?.currency || 'USD').toUpperCase();
                    return (
                      <tr key={tx.id} className="border-t border-slate-200">
                        <td className="px-3 py-2 text-slate-600">{formatDateTime(tx.createdAt)}</td>
                        <td className="px-3 py-2 font-medium text-slate-800">{tx.transactionType || '-'}</td>
                        <td className={`px-3 py-2 font-semibold ${Number(tx.amount || 0) < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                          {currency} {Number(tx.amount || 0).toFixed(2)}
                        </td>
                        <td className="px-3 py-2 text-slate-700">
                          {isPromoDebit ? 'Promo ' : ''}{currency} {Number(tx.balanceAfter || 0).toFixed(2)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">{tx.description || tx.sourceType || '-'}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {activeTab === 'vehicle' ? (
        <div className="space-y-4">
          {carPhotoUrls.length > 0 ? (
            <section className="overflow-hidden border border-slate-300 bg-white">
              <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-800">Car Photos</h2>
                  <p className="text-[11px] text-slate-500">
                    {carPhotoIndex + 1} / {carPhotoUrls.length}
                    {isCurrentDisplayPhoto ? ' · Current display photo' : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {canSetDisplayPhoto ? (
                    <button
                      type="button"
                      onClick={setAsDisplayPhoto}
                      disabled={settingDisplayPhoto || isCurrentDisplayPhoto}
                      className="border border-indigo-600 bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:border-slate-300 disabled:bg-slate-300"
                    >
                      {isCurrentDisplayPhoto
                        ? 'Display photo'
                        : settingDisplayPhoto
                          ? 'Saving…'
                          : 'Make this photo a profile picture'}
                    </button>
                  ) : null}
                  {carPhotoUrls.length > 1 ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setCarPhotoIndex((value) => (value === 0 ? carPhotoUrls.length - 1 : value - 1))}
                        className="border border-slate-300 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        onClick={() => setCarPhotoIndex((value) => (value === carPhotoUrls.length - 1 ? 0 : value + 1))}
                        className="border border-slate-300 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        Next
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              <a href={carPhotoUrls[carPhotoIndex]} target="_blank" rel="noreferrer" className="relative block bg-slate-100">
                {isCurrentDisplayPhoto ? (
                  <span className="absolute left-3 top-3 z-10 rounded-full bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white">
                    Display photo
                  </span>
                ) : null}
                <img
                  src={carPhotoUrls[carPhotoIndex]}
                  alt={`Car photo ${carPhotoIndex + 1}`}
                  className="h-80 w-full object-contain bg-slate-100"
                />
              </a>
            </section>
          ) : null}

          <section className="grid gap-3 border border-slate-300 bg-white p-4 md:grid-cols-2">
            <Field label="Vehicle Status" value={driver.vehicle?.status || 'Not submitted'} />
            <Field label="Vehicle Submitted" value={formatDateTime(driver.vehicle?.submittedAt)} />
            <Field label="Make" value={driver.vehicle?.make || '-'} />
            <Field label="Model" value={driver.vehicle?.model || '-'} />
            <Field label="Plate" value={driver.vehicle?.numberPlate || '-'} />
            <Field label="Selected Tier" value={driver.vehicle?.vehicleTierName || driver.vehicle?.vehicleTierKey || '-'} />
            <Field label="Year" value={driver.vehicleDocs?.year || '-'} />
            <Field label="Color" value={driver.vehicleDocs?.color || '-'} />
            <Field label="Passenger Seats" value={driver.vehicleSpecs?.seatCount ?? '-'} />
            <Field label="Doors" value={driver.vehicleSpecs?.doorCount ?? '-'} />
            <Field label="Category" value={driver.vehicleSpecs?.vehicleCategory || '-'} />
            <Field label="Rejection Reason" value={driver.vehicle?.rejectionReason || '-'} />
          </section>

          {driver.vehicleSpecs ? (
            <section className="border border-slate-300 bg-white p-4">
              <h2 className="text-sm font-semibold text-slate-800">Vehicle Features</h2>
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <Field label="Air Conditioning" value={driver.vehicleSpecs.hasAirConditioning ? 'Yes' : 'No'} />
                <Field label="Charging Ports" value={driver.vehicleSpecs.hasChargingPorts ? 'Yes' : 'No'} />
                <Field label="Wi-Fi" value={driver.vehicleSpecs.hasWifi ? 'Yes' : 'No'} />
                <Field label="Leather Seats" value={driver.vehicleSpecs.hasLeatherSeats ? 'Yes' : 'No'} />
                <Field label="Large Luggage Space" value={driver.vehicleSpecs.hasLargeLuggageSpace ? 'Yes' : 'No'} />
                <Field label="Sliding Doors" value={driver.vehicleSpecs.hasSlidingDoors ? 'Yes' : 'No'} />
                <Field label="High-End Vehicle" value={driver.vehicleSpecs.isHighEnd ? 'Yes' : 'No'} />
              </div>
            </section>
          ) : null}

          {driver.tierAssessment ? (
            <section className="border border-slate-300 bg-white p-4">
              <div className="flex flex-col gap-2 border-b border-slate-200 pb-3 md:flex-row md:items-center md:justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-800">Automatic Tier Assessment</h2>
                  <p className="mt-1 text-xs text-slate-500">Based on the structured vehicle details submitted by the driver.</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <span className="rounded-full bg-sky-50 px-2 py-1 text-[11px] font-semibold text-sky-700 ring-1 ring-sky-200">
                    Selected: {driver.tierAssessment.selectedTierName || 'None'}
                  </span>
                  <span className="rounded-full bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-700 ring-1 ring-indigo-200">
                    Recommended: {driver.tierAssessment.recommendedTierName || 'No match'}
                  </span>
                </div>
              </div>

              <div className="mt-4 space-y-3">
                {driver.tierAssessment.evaluations?.map((evaluation) => (
                  <article key={evaluation.tierKey} className="border border-slate-200 bg-slate-50 p-3">
                    <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                      <div>
                        <p className="text-sm font-semibold text-slate-900">{evaluation.tierName}</p>
                        <p className="mt-0.5 text-xs text-slate-500">
                          Required checks: {evaluation.metRequired}/{evaluation.totalRequired}
                          {evaluation.totalPreferred ? ` - Preferred checks: ${evaluation.metPreferred}/${evaluation.totalPreferred}` : ''}
                        </p>
                      </div>
                      <AssessmentBadge passed={evaluation.eligible}>
                        {evaluation.eligible ? 'Eligible' : 'Not eligible'}
                      </AssessmentBadge>
                    </div>

                    <div className="mt-3 grid gap-2 md:grid-cols-2">
                      {(evaluation.checks || []).map((check, index) => (
                        <div key={`${evaluation.tierKey}-${index}`} className="border border-slate-200 bg-white px-3 py-2">
                          <div className="flex items-center justify-between gap-3">
                            <p className="text-xs font-semibold text-slate-800">{check.label}</p>
                            <AssessmentBadge passed={check.passed}>{check.passed ? 'Pass' : 'Fail'}</AssessmentBadge>
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500">Expected: {check.expected}</p>
                          <p className="mt-0.5 text-[11px] text-slate-600">Actual: {String(check.actual ?? '-')}</p>
                        </div>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {activeTab === 'documents' ? (
        <section className="space-y-4">
          {canUploadProfileDocuments ? (
            <form
              key={manualDocsFormKey}
              onSubmit={submitManualProfileDocuments}
              className="border border-indigo-200 bg-indigo-50 p-4"
            >
              <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Assist Profile Document Upload</h2>
                  <p className="mt-1 text-xs text-slate-600">
                    Upload missing driver profile documents when the driver app/camera flow fails.
                  </p>
                </div>
                <button
                  type="submit"
                  disabled={manualDocsSubmitting}
                  className="border border-indigo-700 bg-indigo-700 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-600 disabled:cursor-not-allowed disabled:border-slate-300 disabled:bg-slate-300"
                >
                  {manualDocsSubmitting ? 'Uploading…' : 'Save Documents'}
                </button>
              </div>

              <div className="mt-4 grid gap-3 md:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-700">
                  National ID Number
                  <input
                    name="nationalIdNumber"
                    defaultValue={driver?.profileDocs?.nationalIdNumber || ''}
                    className="mt-1 w-full border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-800"
                    placeholder="Existing value is kept if blank"
                  />
                </label>
                <label className="block text-xs font-semibold text-slate-700">
                  Driver Licence Number
                  <input
                    name="driverLicenceNumber"
                    defaultValue={driver?.profileDocs?.driverLicenceNumber || ''}
                    className="mt-1 w-full border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-800"
                    placeholder="Existing value is kept if blank"
                  />
                </label>
                <label className="block text-xs font-semibold text-slate-700">
                  Date of Birth
                  <input
                    type="date"
                    name="dateOfBirth"
                    defaultValue={driver?.profileDocs?.dateOfBirth || ''}
                    className="mt-1 w-full border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-800"
                  />
                </label>
                <label className="block text-xs font-semibold text-slate-700">
                  Licence Expiration
                  <input
                    type="date"
                    name="driverLicenceExpiresAt"
                    defaultValue={driver?.profileDocs?.driverLicenceExpiresAt || ''}
                    className="mt-1 w-full border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-800"
                  />
                </label>
                {[
                  ['nationalIdFront', 'National ID Front'],
                  ['nationalIdBack', 'National ID Back'],
                  ['driverLicence', 'Driver Licence'],
                  ['selfie', 'Selfie'],
                  ['selfieWithIdCard', 'Selfie With ID'],
                ].map(([name, label]) => (
                  <label key={name} className="block border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700">
                    {label}
                    <input
                      type="file"
                      name={name}
                      accept="image/jpeg,image/png,image/webp,application/pdf"
                      className="mt-2 block w-full text-xs font-normal text-slate-600 file:mr-3 file:border-0 file:bg-slate-900 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-white"
                    />
                  </label>
                ))}
              </div>
              {manualDocsMessage ? (
                <p className="mt-3 border border-indigo-200 bg-white px-3 py-2 text-xs text-indigo-800">{manualDocsMessage}</p>
              ) : null}
            </form>
          ) : null}

          <section className="overflow-hidden border border-slate-300 bg-white">
            <div className="border-b border-slate-200 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-800">Documents</h2>
            </div>
            <div className="p-4">
              <div className="grid gap-3 md:grid-cols-2">
                {documents.length === 0 ? (
                  <p className="text-sm text-slate-500">No documents submitted.</p>
                ) : (
                  documents.map((doc) => (
                    <article key={`${doc.label}-${doc.url}`} className="overflow-hidden border border-slate-200 bg-slate-50">
                      <a href={doc.url} target="_blank" rel="noreferrer" className="block bg-slate-100">
                        <img src={doc.url} alt={doc.label} className="h-64 w-full object-contain bg-slate-100" />
                      </a>
                      <div className="border-t border-slate-200 px-3 py-2">
                        <p className="text-xs font-semibold text-slate-700">{doc.label}</p>
                        <a
                          href={doc.url}
                          target="_blank"
                          rel="noreferrer"
                          className="mt-1 inline-block text-[11px] font-semibold text-indigo-700 hover:text-indigo-500"
                        >
                          Open full image
                        </a>
                      </div>
                    </article>
                  ))
                )}
              </div>
            </div>
          </section>
        </section>
      ) : null}

      {activeTab === 'trips' ? (
        <section className="overflow-hidden border border-slate-300 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-800">Trips</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[#0f172a] text-left text-[11px] uppercase tracking-wide text-slate-200">
                  <th className="rounded-tl-sm px-4 py-3 font-semibold">Passenger</th>
                  <th className="px-4 py-3 font-semibold">Route</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold">Fare</th>
                  <th className="px-4 py-3 font-semibold">Completed</th>
                  <th className="rounded-tr-sm px-4 py-3 font-semibold text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {trips.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-xs text-slate-500">No trips yet.</td>
                  </tr>
                ) : (
                  trips.map((trip) => (
                    <tr key={trip.id} className="border-b border-slate-200 hover:bg-slate-50">
                      <td className="px-4 py-3 text-slate-800">{trip.passengerName || trip.passengerUserId || '-'}</td>
                      <td className="px-4 py-3 text-slate-700">{trip.pickupLabel} to {trip.dropoffLabel}</td>
                      <td className="px-4 py-3 text-slate-700">{trip.status}</td>
                      <td className="px-4 py-3 text-slate-700">{trip.estimatedAmount !== null ? `$${Number(trip.estimatedAmount).toFixed(2)}` : '-'}</td>
                      <td className="px-4 py-3 text-slate-700">{formatDateTime(trip.completedAt || trip.cancelledAt || trip.requestedAt)}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            navigate(`/dashboard/ride-operations/${trip.publicId || trip.id}`, {
                              state: {
                                fromDriverId: driver.id,
                                fromDriverName: getDriverDisplayName(driver),
                              },
                            })
                          }
                          className="text-slate-700 transition hover:text-indigo-600"
                          title="View trip"
                        >
                          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true">
                            <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" stroke="currentColor" strokeWidth="1.8" />
                            <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {activeTab === 'reviews' ? (
        <section className="border border-slate-300 bg-white p-4">
          <div className="flex items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-800">Passenger Reviews</h2>
              <p className="mt-1 text-xs text-slate-500">Ratings and comments left after completed trips.</p>
            </div>
            <div className="text-right">
              <p className="text-[11px] uppercase tracking-[0.18em] text-slate-500">Average</p>
              <p className="text-lg font-semibold text-slate-900">{averageRating ? averageRating.toFixed(1) : '-'}</p>
            </div>
          </div>

          {reviews.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">No reviews yet.</p>
          ) : (
            <div className="mt-4 space-y-3">
              {reviews.map((review) => (
                <article key={`${review.rideId}-${review.completedAt || review.review}`} className="border border-slate-200 bg-slate-50 px-3 py-3">
                  <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
                    <div>
                      <p className="text-sm font-semibold text-slate-800">{review.pickupLabel} to {review.dropoffLabel}</p>
                      <p className="mt-1 text-[11px] text-slate-500">{formatDateTime(review.completedAt)}</p>
                    </div>
                    {review.rating !== null ? <StarRating value={review.rating} /> : null}
                  </div>
                  <p className="mt-3 text-sm text-slate-700">{review.review || 'No written review.'}</p>
                  <button
                    type="button"
                    onClick={() =>
                      navigate(`/dashboard/ride-operations/${review.ridePublicId || review.rideId}`, {
                        state: {
                          fromDriverId: driver.id,
                          fromDriverName: getDriverDisplayName(driver),
                        },
                      })
                    }
                    className="mt-3 inline-flex items-center gap-2 text-xs font-semibold text-indigo-700 hover:text-indigo-500"
                  >
                    View Trip
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true">
                      <path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {activeTab === 'verification' ? (
        <section className="grid gap-3 border border-slate-300 bg-white p-4 md:grid-cols-2">
          <Field label="Profile Status" value={driver.profile?.status || 'Not submitted'} />
          <Field label="Profile Submitted" value={formatDateTime(driver.profile?.submittedAt)} />
          <Field label="Profile Rejection" value={driver.profile?.rejectionReason || '-'} />
          <Field label="Vehicle Status" value={driver.vehicle?.status || 'Not submitted'} />
          <Field label="Vehicle Submitted" value={formatDateTime(driver.vehicle?.submittedAt)} />
          <Field label="Vehicle Rejection" value={driver.vehicle?.rejectionReason || '-'} />
        </section>
      ) : null}
    </section>
  )
}
