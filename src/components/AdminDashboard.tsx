'use client'

import { useState, useEffect, useCallback } from 'react'
import { Search, Filter, Calendar, User, MapPin, Phone, Clock, Scan, X, Trash2, FlaskConical, HeartHandshake, Hash, Users, CalendarCheck, Download, Pencil, BarChart3, UserPlus, LayoutDashboard } from 'lucide-react'
import { Appointment, HEALTH_FACILITIES, APPOINTMENT_STATUSES, TEST_CONFIG, MAX_ONLINE_CAPACITY, parseOnlineCapacity, type AppointmentStatus } from '@/lib/types'
import { computeAge, formatPatientName } from '@/lib/appointments'
import QRScanner from './QRScanner'
import WalkinModal from './WalkinModal'
import BlockedDatesModal from './BlockedDatesModal'

const PAGE_SIZE = 25

const STATUS_STYLES: Record<AppointmentStatus, string> = {
  pending: 'bg-warn-surface text-warn border border-warn/30',
  confirmed: 'bg-soft text-brand border border-brand/30',
  completed: 'bg-ok-surface text-ok border border-ok/30',
  cancelled: 'bg-disabled text-muted border border-line',
}

function toCsvCell(value: string | number): string {
  const s = String(value ?? '')
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function todayLocal(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export default function AdminDashboard() {
  const [appointments, setAppointments] = useState<Appointment[]>([])
  const [searchTerm, setSearchTerm] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [facilityFilter, setFacilityFilter] = useState('')
  const [dateFilter, setDateFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [yakapOnly, setYakapOnly] = useState(false)
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [stats, setStats] = useState({ total: 0, today: 0, yakap: 0 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [showScanner, setShowScanner] = useState(false)
  const [scanError, setScanError] = useState('')
  const [selectedAppointment, setSelectedAppointment] = useState<Appointment | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [updatingStatus, setUpdatingStatus] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editForm, setEditForm] = useState({ last_name: '', first_name: '', middle_name: '', birthdate: '', contact_number: '', consultation_facility: '', appointment_date: '' })
  const [editError, setEditError] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [showQuotas, setShowQuotas] = useState(false)
  const [quotaDate, setQuotaDate] = useState(() => todayLocal())
  const [quotaCounts, setQuotaCounts] = useState<Record<string, number>>({})
  const [quotaWalkins, setQuotaWalkins] = useState<Record<string, number>>({})
  const [quotaTotals, setQuotaTotals] = useState<Record<string, number>>({})
  const [quotaCapacities, setQuotaCapacities] = useState<Record<string, number>>({})
  const [quotaWalkinCapacities, setQuotaWalkinCapacities] = useState<Record<string, number>>({})
  const [quotaAvailable, setQuotaAvailable] = useState<Record<string, number>>({})
  const [quotaWalkinAvailable, setQuotaWalkinAvailable] = useState<Record<string, number>>({})
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({})
  const [quotaWalkinDrafts, setQuotaWalkinDrafts] = useState<Record<string, string>>({})
  const [quotaSaving, setQuotaSaving] = useState('')
  const [quotaSaved, setQuotaSaved] = useState('')
  const [quotaSaveError, setQuotaSaveError] = useState('')
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [quotaError, setQuotaError] = useState('')
  const [quotaOverridden, setQuotaOverridden] = useState<Record<string, boolean>>({})
  // null until the first successful load, so "not known yet" never renders as
  // "the feature is off".
  const [quotaOverridesAvailable, setQuotaOverridesAvailable] = useState<boolean | null>(null)
  const [quotaDefaults, setQuotaDefaults] = useState<Record<string, number>>({})
  const [showWalkin, setShowWalkin] = useState(false)
  const [showBlockDate, setShowBlockDate] = useState(false)

  // list from server, admin api only. Session cookie is used.
  const fetchAppointments = useCallback(async (pageNum: number, search: string, facility: string, date: string, status: string, yakap: boolean) => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({
        page: String(pageNum),
        limit: String(PAGE_SIZE),
        ...(search.trim() ? { search: search.trim() } : {}),
        ...(facility ? { facility } : {}),
        ...(date ? { date } : {}),
        ...(status ? { status } : {}),
        ...(yakap ? { yakap: 'true' } : {}),
      })
      const [listRes, todayRes, yakapRes] = await Promise.all([
        fetch(`/api/appointments?${params.toString()}`, { credentials: 'same-origin', cache: 'no-store' }),
        fetch(`/api/appointments?date=${todayLocal()}&limit=1`, { credentials: 'same-origin', cache: 'no-store' }),
        fetch(`/api/appointments?yakap=true&limit=1`, { credentials: 'same-origin', cache: 'no-store' }),
      ])
      if (listRes.status === 401) throw new Error('Session expired. Please log in again.')
      if (!listRes.ok) throw new Error('Failed to load appointments.')
      const listJson = await listRes.json()
      setAppointments(listJson.data ?? [])
      setTotal(listJson.total ?? 0)
      // counts from server so paging is correct
      const tJson = todayRes.ok ? await todayRes.json().catch(() => null) : null
      const yJson = yakapRes.ok ? await yakapRes.json().catch(() => null) : null
      setStats({
        total: listJson.total ?? 0,
        today: typeof tJson?.total === 'number' ? tJson.total : 0,
        yakap: typeof yJson?.total === 'number' ? yJson.total : 0,
      })
    } catch (err) {
      console.error('Error fetching appointments:', err)
      setError(err instanceof Error ? err.message : 'Failed to load appointments.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim())
    }, 400)
    return () => clearTimeout(t)
  }, [searchTerm])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchAppointments(page, debouncedSearch, facilityFilter, dateFilter, statusFilter, yakapOnly)
  }, [fetchAppointments, page, debouncedSearch, facilityFilter, dateFilter, statusFilter, yakapOnly])

  // stat cards are also filters. total clears, today shows today, yakap shows members.
  const showAll = () => {
    setPage(1)
    setSearchTerm('')
    setFacilityFilter('')
    setDateFilter('')
    setStatusFilter('')
    setYakapOnly(false)
  }
  const showToday = () => {
    setPage(1)
    setYakapOnly(false)
    setDateFilter(todayLocal())
  }
  const showYakap = () => {
    setPage(1)
    setDateFilter('')
    setYakapOnly(true)
  }
  const todayStr = todayLocal()
  const totalActive = !dateFilter && !yakapOnly
  const todayActive = dateFilter === todayStr && !yakapOnly
  const yakapActive = yakapOnly

  const fetchQuotas = useCallback(async (date: string): Promise<boolean> => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
    setQuotaLoading(true)
    setQuotaError('')
    try {
      const res = await fetch(`/api/quotas?date=${encodeURIComponent(date)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        // keep old numbers, do not show failed load as zero
        throw new Error((json as { error?: string }).error ?? 'Failed to fetch quota data')
      }
      const capacities =
        (json as { capacities?: Record<string, number> }).capacities ?? {}
      const walkinCapacities =
        (json as { walkinCapacities?: Record<string, number> }).walkinCapacities ?? {}
      setQuotaCounts((json as { counts?: Record<string, number> }).counts ?? {})
      setQuotaWalkins((json as { walkinCounts?: Record<string, number> }).walkinCounts ?? {})
      setQuotaTotals((json as { totalCounts?: Record<string, number> }).totalCounts ?? {})
      setQuotaCapacities(capacities)
      setQuotaWalkinCapacities(walkinCapacities)
      setQuotaAvailable((json as { available?: Record<string, number> }).available ?? {})
      setQuotaWalkinAvailable(
        (json as { walkinAvailable?: Record<string, number> }).walkinAvailable ?? {}
      )
      setQuotaOverridesAvailable(
        (json as { overridesAvailable?: boolean }).overridesAvailable !== false
      )
      const overrides = (json as { overrides?: string[] }).overrides ?? []
      setQuotaOverridden(
        Object.fromEntries(
          Object.keys(capacities).map((label) => [label, overrides.includes(label)])
        )
      )
      setQuotaDefaults(
        (json as { defaultCapacities?: Record<string, number> }).defaultCapacities ?? {}
      )
      setQuotaDrafts(
        Object.fromEntries(
          Object.entries(capacities).map(([label, value]) => [label, String(value)])
        )
      )
      setQuotaWalkinDrafts(
        Object.fromEntries(
          Object.entries(walkinCapacities).map(([label, value]) => [label, String(value)])
        )
      )
      return true
    } catch (err) {
      setQuotaError(err instanceof Error ? err.message : 'Failed to fetch quota data')
      return false
    } finally {
      setQuotaLoading(false)
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (showQuotas) void fetchQuotas(quotaDate)
  }, [showQuotas, quotaDate, fetchQuotas])

  const saveCapacity = async (label: string) => {
    const capacity = parseOnlineCapacity(quotaDrafts[label])
    const walkinCapacity = parseOnlineCapacity(quotaWalkinDrafts[label])
    if (capacity === null || walkinCapacity === null) {
      setQuotaSaved('')
      setQuotaSaveError(
        `Online and walk-in capacity for ${label} must be whole numbers from 0 to ${MAX_ONLINE_CAPACITY}.`
      )
      return
    }
    setQuotaSaving(label)
    setQuotaSaved('')
    setQuotaSaveError('')
    try {
      const res = await fetch('/api/admin/capacities', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          test_label: label,
          max_online_capacity: capacity,
          max_walkin_capacity: walkinCapacity,
          scope: 'date',
          date: quotaDate,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) throw new Error('Session expired. Please log in again.')
      if (!res.ok) {
        throw new Error(
          (json as { error?: string }).error ?? 'Failed to update the test capacity.'
        )
      }
      const refreshed = await fetchQuotas(quotaDate)
      if (refreshed) {
        setQuotaSaved(`${label} capacity for ${quotaDate} saved.`)
      } else {
        setQuotaSaveError(
          `${label} capacity for ${quotaDate} was saved, but the capacity table could not be refreshed. Reload the page to confirm.`
        )
      }
    } catch (err) {
      setQuotaSaveError(
        err instanceof Error ? err.message : 'Failed to update the test capacity.'
      )
    } finally {
      setQuotaSaving('')
    }
  }

  const clearDateCapacity = async (label: string) => {
    setQuotaSaving(label)
    setQuotaSaved('')
    setQuotaSaveError('')
    try {
      const res = await fetch('/api/admin/capacities', {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test_label: label, date: quotaDate }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) throw new Error('Session expired. Please log in again.')
      if (!res.ok) {
        throw new Error(
          (json as { error?: string }).error ?? 'Failed to remove the date capacity.'
        )
      }
      const refreshed = await fetchQuotas(quotaDate)
      if (refreshed) {
        setQuotaSaved(`${label} now uses the default capacity on ${quotaDate}.`)
      } else {
        setQuotaSaveError(
          `${label} no longer has an override on ${quotaDate}, but the capacity table could not be refreshed. Reload the page to confirm.`
        )
      }
    } catch (err) {
      setQuotaSaveError(
        err instanceof Error ? err.message : 'Failed to remove the date capacity.'
      )
    } finally {
      setQuotaSaving('')
    }
  }

  // server already filters, just keep name so template stays same
  const filteredAppointments = appointments

  const handleScanResult = async (result: string) => {
    setShowScanner(false)
    setScanError('')
    const id = result.trim()
    if (!id) return
    // Always verify on the server: session, UUID, status, date and
    // one-time use (checked_in_at). No local fast-path.
    try {
      const res = await fetch(`/api/appointments/${encodeURIComponent(id)}/check-in`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const json = await res.json().catch(() => ({}))
      const data = (json as { data?: Appointment }).data
      const errMsg = (json as { error?: string }).error
      if (res.status === 401) {
        setScanError('Session expired. Please log in again.')
        return
      }
      if (res.status === 404) {
        setScanError('Appointment not found with this QR code.')
        return
      }
      if (res.status === 400) {
        setScanError('This QR code is not a valid appointment QR.')
        return
      }
      if (res.status === 409) {
        if (data) {
          openDetails(data)
          setDeleteError(errMsg || 'This QR code cannot be checked in.')
        } else {
          setScanError(errMsg || 'This QR code cannot be checked in.')
        }
        return
      }
      if (!res.ok || !data) {
        setScanError(errMsg || 'QR check-in failed. Please try again.')
        return
      }
      openDetails(data)
      setAppointments(prev => prev.map(a => (a.id === data.id ? data : a)))
    } catch (err) {
      console.error('QR check-in failed:', err)
      setScanError('QR check-in failed. Please try again.')
    }
  }

  const openDetails = (appointment: Appointment) => {
    setSelectedAppointment(appointment)
    setConfirmingDelete(false)
    setDeleteError('')
    setEditing(false)
    setEditError('')
  }

  const closeDetails = () => {
    setSelectedAppointment(null)
    setConfirmingDelete(false)
    setDeleteError('')
    setEditing(false)
    setEditError('')
  }

  const handleDelete = async () => {
    if (!selectedAppointment) return
    setDeleting(true)
    setDeleteError('')
    try {
      const res = await fetch(`/api/appointments/${encodeURIComponent(selectedAppointment.id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        throw new Error((json as { error?: string }).error ?? 'Delete failed.')
      }
      setAppointments(prev => prev.filter(apt => apt.id !== selectedAppointment.id))
      setTotal(t => Math.max(t - 1, 0))
      closeDetails()
    } catch (err) {
      console.error('Error deleting appointment:', err)
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete. Please try again.')
    } finally {
      setDeleting(false)
    }
  }

  const handleStatusChange = async (next: AppointmentStatus) => {
    if (!selectedAppointment || updatingStatus) return
    setUpdatingStatus(true)
    setDeleteError('')
    try {
      const res = await fetch(`/api/appointments/${encodeURIComponent(selectedAppointment.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ status: next }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        const rawDetails = (json as { details?: unknown }).details
        const details = Array.isArray(rawDetails)
          ? rawDetails.slice(0, 2).join(' ')
          : typeof rawDetails === 'string' && rawDetails
            ? rawDetails
            : ''
        const base = (json as { error?: string }).error ?? 'Status update failed.'
        throw new Error(details ? `${base}${base.endsWith('.') ? ' ' : ': '}${details}` : base)
      }
      const updated = { ...selectedAppointment, status: next }
      setSelectedAppointment(updated)
      setAppointments(prev => prev.map(a => (a.id === updated.id ? updated : a)))
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to update status.')
    } finally {
      setUpdatingStatus(false)
    }
  }

  const openEdit = () => {
    if (!selectedAppointment) return
    // Old rows may only have patient_name; split "Last, First Middle" as fallback.
    let last = selectedAppointment.last_name ?? ''
    let first = selectedAppointment.first_name ?? ''
    let middle = selectedAppointment.middle_name ?? ''
    if (!last && !first && selectedAppointment.patient_name) {
      const raw = selectedAppointment.patient_name.trim()
      if (raw.includes(',')) {
        const [l, rest] = raw.split(',', 2)
        last = l.trim()
        const parts = (rest ?? '').trim().split(/\s+/)
        first = parts.shift() ?? ''
        middle = parts.join(' ')
      } else {
        const parts = raw.split(/\s+/)
        first = parts.shift() ?? ''
        last = parts.pop() ?? ''
        middle = parts.join(' ')
      }
    }
    setEditForm({
      last_name: last,
      first_name: first,
      middle_name: middle,
      birthdate: selectedAppointment.birthdate ?? '',
      contact_number: selectedAppointment.contact_number ?? '',
      consultation_facility: selectedAppointment.consultation_facility,
      appointment_date: selectedAppointment.appointment_date,
    })
    setEditError('')
    setEditing(true)
  }

  const handleSaveEdit = async () => {
    if (!selectedAppointment || savingEdit) return
    setSavingEdit(true)
    setEditError('')
    try {
      const res = await fetch(`/api/appointments/${encodeURIComponent(selectedAppointment.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          last_name: editForm.last_name,
          first_name: editForm.first_name,
          middle_name: editForm.middle_name,
          birthdate: editForm.birthdate,
          contact_number: editForm.contact_number,
          consultation_facility: editForm.consultation_facility,
          yakap_registered: selectedAppointment.yakap_registered,
          yakap_facility: selectedAppointment.yakap_facility ?? null,
          selected_tests: selectedAppointment.selected_tests,
          appointment_date: editForm.appointment_date,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        const details = Array.isArray((json as { details?: string[] }).details)
          ? `: ${(json as { details: string[] }).details.join(' ')}`
          : ''
        throw new Error(`${(json as { error?: string }).error ?? 'Update failed.'}${details}`)
      }
      const last = editForm.last_name.trim()
      const first = editForm.first_name.trim()
      const middle = editForm.middle_name.trim()
      const birthdate = editForm.birthdate
      const computedAge = birthdate ? computeAge(birthdate) : NaN
      const updated = {
        ...selectedAppointment,
        patient_name: last && first ? formatPatientName(last, first, middle) : selectedAppointment.patient_name,
        last_name: last,
        first_name: first,
        middle_name: middle,
        birthdate,
        age: Number.isInteger(computedAge) && (computedAge as number) >= 0 ? (computedAge as number) : selectedAppointment.age,
        contact_number: editForm.contact_number.trim(),
        consultation_facility: editForm.consultation_facility,
        appointment_date: editForm.appointment_date,
      }
      setSelectedAppointment(updated)
      setAppointments(prev => prev.map(a => (a.id === updated.id ? updated : a)))
      setEditing(false)
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to save changes.')
    } finally {
      setSavingEdit(false)
    }
  }

  const handleExportCsv = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const all: Appointment[] = []
      let p = 1
      for (;;) {
        const params = new URLSearchParams({
          page: String(p),
          limit: '100',
          ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}),
          ...(facilityFilter ? { facility: facilityFilter } : {}),
          ...(dateFilter ? { date: dateFilter } : {}),
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(yakapOnly ? { yakap: 'true' } : {}),
        })
        const res = await fetch(`/api/appointments?${params.toString()}`, { credentials: 'same-origin' })
        if (!res.ok) throw new Error('Export failed.')
        const json = (await res.json()) as { data?: Appointment[]; total?: number }
        const rows = json.data ?? []
        all.push(...rows)
        if (rows.length < 100 || all.length >= (json.total ?? 0) || all.length >= 2000) break
        p += 1
      }
      const header = ['id', 'last_name', 'first_name', 'middle_name', 'birthdate', 'patient_name', 'age', 'contact_number', 'consultation_facility', 'yakap_registered', 'yakap_facility', 'selected_tests', 'appointment_date', 'status', 'created_at']
      const lines = [header.join(',')]
      for (const a of all) {
        lines.push(
          [a.id, a.last_name ?? '', a.first_name ?? '', a.middle_name ?? '', a.birthdate ?? '', a.patient_name, a.age, a.contact_number ?? '', a.consultation_facility, a.yakap_registered ? 'YES' : 'NO', a.yakap_facility ?? '', a.selected_tests.join('; '), a.appointment_date, a.status, a.created_at]
            .map(toCsvCell)
            .join(',')
        )
      }
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `appointments-${dateFilter || 'all'}-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error('Export failed:', err)
      setError('CSV export failed. Please try again.')
    } finally {
      setExporting(false)
    }
  }

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    })
  }

  const formatDateTime = (dateString: string) => {
    return new Date(dateString).toLocaleString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="text-center">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-brand mx-auto" role="status" aria-label="Loading appointments" />
          <p className="mt-4 text-sm text-muted">Loading appointments…</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-[60vh] p-4">
        <div className="card text-center p-6 max-w-md">
          <p className="text-danger font-semibold">{error}</p>
          <button
            onClick={() => {
              fetchAppointments(page, debouncedSearch, facilityFilter, dateFilter, statusFilter, yakapOnly)
            }}
            className="btn btn-primary mt-4"
          >
            Retry
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-page p-4 sm:p-6">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 mb-6">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-navy flex items-center justify-center shadow-md shrink-0">
              <LayoutDashboard className="w-6 h-6 text-white" />
            </div>
            <div>
              <p className="text-xs font-semibold text-brand">City Health Office &middot; Bacolod City</p>
              <h1 className="text-2xl font-semibold text-navy mt-0.5">Admin Dashboard</h1>
            </div>
          </div>
          <button
            onClick={() => setShowScanner(!showScanner)}
            className="btn btn-secondary bg-navy text-white border-navy hover:bg-navy/90 hover:border-navy"
          >
            <Scan className="w-4 h-4" />
            {showScanner ? 'Close Scanner' : 'Scan QR Code'}
          </button>
        </div>

        {/* Stat Cards — clickable filters */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4 mb-6">
          <button
            onClick={showAll}
            aria-pressed={totalActive}
            title="Show all appointments"
            className={`card text-left p-4 sm:p-5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${totalActive ? 'border-brand bg-soft ring-2 ring-brand/20' : 'border-line bg-white hover:border-brand/40'}`}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-muted">Total Appointments</p>
                <p className="text-2xl sm:text-3xl font-semibold tabular-nums text-ink mt-1">{stats.total}</p>
                <p className="text-xs text-muted mt-0.5">Across all dates</p>
              </div>
              <div className="w-11 h-11 rounded-xl bg-soft flex items-center justify-center shrink-0">
                <Users className="w-5 h-5 text-brand" />
              </div>
            </div>
          </button>
          <button
            onClick={todayActive ? showAll : showToday}
            aria-pressed={todayActive}
            title="Show today's appointments"
            className={`card text-left p-4 sm:p-5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${todayActive ? 'border-brand bg-soft ring-2 ring-brand/20' : 'border-line bg-white hover:border-brand/40'}`}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-muted">Today&apos;s Appointments</p>
                <p className="text-2xl sm:text-3xl font-semibold tabular-nums text-ink mt-1">{stats.today}</p>
                <p className="text-xs text-muted mt-0.5">Scheduled for today</p>
              </div>
              <div className="w-11 h-11 rounded-xl bg-warn-surface flex items-center justify-center shrink-0">
                <CalendarCheck className="w-5 h-5 text-warn" />
              </div>
            </div>
          </button>
          <button
            onClick={yakapActive ? showAll : showYakap}
            aria-pressed={yakapActive}
            title="Show YAKAP-registered patients"
            className={`card text-left p-4 sm:p-5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${yakapActive ? 'border-brand bg-soft ring-2 ring-brand/20' : 'border-line bg-white hover:border-brand/40'}`}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-muted">YAKAP Registered</p>
                <p className="text-2xl sm:text-3xl font-semibold tabular-nums text-ink mt-1">{stats.yakap}</p>
                <p className="text-xs text-muted mt-0.5">PhilHealth YAKAP members</p>
              </div>
              <div className="w-11 h-11 rounded-xl bg-ok-surface flex items-center justify-center shrink-0">
                <HeartHandshake className="w-5 h-5 text-ok" />
              </div>
            </div>
          </button>
        </div>

        {/* QR Scanner */}
        {showScanner && (
          <div className="mb-6">
            <QRScanner onScan={handleScanResult} onClose={() => setShowScanner(false)} />
          </div>
        )}
        {scanError && (
          <div className="mb-6 p-3 bg-warn-surface border border-warn/30 rounded-xl text-sm text-warn" role="alert">
            {scanError}
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-wrap gap-2 mb-4">
          <button
            onClick={() => setShowWalkin(true)}
            className="btn btn-primary"
          >
            <UserPlus className="w-4 h-4" />
            Add Walk-in
          </button>
          <button
            onClick={handleExportCsv}
            disabled={exporting}
            className="btn btn-secondary"
          >
            <Download className="w-4 h-4" />
            {exporting ? 'Exporting…' : 'Export CSV'}
          </button>
          <button
            onClick={() => setShowQuotas(v => !v)}
            className={`btn ${showQuotas ? 'bg-navy text-white border-navy' : 'bg-white border-line text-ink hover:bg-soft'}`}
            aria-expanded={showQuotas}
          >
            <BarChart3 className="w-4 h-4" />
            {showQuotas ? 'Hide Capacity' : 'Daily Capacity'}
          </button>
          <button
            onClick={() => setShowBlockDate(true)}
            title="Close a date to new bookings"
            className="btn btn-secondary"
          >
            <Calendar className="w-4 h-4" />
            Block Date
          </button>
          <button
            onClick={() => { setPage(1); setYakapOnly(v => !v) }}
            aria-pressed={yakapOnly}
            title="Show only YAKAP-registered patients"
            className={`btn ${yakapOnly ? 'bg-navy text-white border-navy' : 'bg-white border-line text-ink hover:bg-soft'}`}
          >
            <HeartHandshake className="w-4 h-4" />
            YAKAP only
          </button>
        </div>

        {/* Daily quotas */}
        {showQuotas && (
          <div className="card p-4 sm:p-5 mb-6">
            <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 mb-4">
              <div>
                <h2 className="section-title">Daily capacity by test</h2>
                <p className="hint mt-0.5">
                  These limits apply to the selected date only. A test without a
                  saved capacity for that date uses its test default, which is shown
                  next to the number. &quot;Use default&quot; removes the date override.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <label htmlFor="quota-date" className="text-xs font-semibold text-muted">Date</label>
                <input
                  id="quota-date"
                  type="date"
                  value={quotaDate}
                  onChange={(e) => {
                    setQuotaDate(e.target.value)
                    setQuotaSaved('')
                    setQuotaSaveError('')
                  }}
                  className="field field-sm w-auto"
                />
              </div>
            </div>
            {quotaLoading && (
              <p className="flex items-center gap-2 text-sm text-muted mb-2">
                <span className="w-3.5 h-3.5 border-2 border-brand/30 border-t-brand rounded-full animate-spin" aria-hidden="true" />
                Loading quotas…
              </p>
            )}
            {quotaError && <p className="text-sm text-danger mb-2">{quotaError}</p>}
            {quotaOverridesAvailable === false && (
              <p
                className="text-sm text-warn bg-warn-surface border border-warn/30 rounded-xl px-3 py-2 mb-2"
                role="alert"
              >
                Per-date capacity is unavailable: the <code>test_capacity_overrides</code> table is
                missing, so every date uses the test-level default capacities shown below. Bookings
                keep working on those defaults. Apply{' '}
                <code>mysql/migrate_test_capacity_overrides.sql</code> and reload to enable
                date-specific capacity.
              </p>
            )}
            {quotaSaved && (
              <p className="text-sm text-ok bg-ok-surface border border-ok/30 rounded-xl px-3 py-2 mb-2" role="status">
                {quotaSaved}
              </p>
            )}
            {quotaSaveError && (
              <p className="text-sm text-danger bg-danger-surface border border-danger/30 rounded-xl px-3 py-2 mb-2" role="alert">
                {quotaSaveError}
              </p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {Object.values(TEST_CONFIG).map(t => {
                const booked = quotaCounts[t.label] ?? 0
                const walkins = quotaWalkins[t.label] ?? 0
                const total = quotaTotals[t.label] ?? booked + walkins
                const capacity = quotaCapacities[t.label] ?? 0
                const walkinCapacity = quotaWalkinCapacities[t.label] ?? 0
                const onlineAvailable =
                  quotaAvailable[t.label] ?? Math.max(0, capacity - booked)
                const walkinAvailable =
                  quotaWalkinAvailable[t.label] ??
                  Math.max(0, walkinCapacity - walkins)
                const pct = capacity > 0
                  ? Math.round((onlineAvailable / capacity) * 100)
                  : 0
                const walkinPct = walkinCapacity > 0
                  ? Math.round((walkinAvailable / walkinCapacity) * 100)
                  : 0
                const onlineFull = onlineAvailable <= 0
                const walkinFull = walkinAvailable <= 0
                const cardFull = onlineFull && walkinFull
                const saving = quotaSaving === t.label
                return (
                  <div key={t.label} className={`card p-3.5 transition-colors ${cardFull ? 'border-danger/30 bg-danger-surface/60' : 'border-line bg-white'}`}>
                    <div className="flex flex-wrap items-center justify-between gap-1.5 text-sm">
                      <span className="font-semibold text-ink truncate" title={t.label}>{t.label}</span>
                      {quotaOverridden[t.label] ? (
                        <span
                          className="badge shrink-0 rounded-lg bg-brand/10 text-brand border-brand/30"
                          title={`Set for ${quotaDate}; the default is ${quotaDefaults[t.label] ?? 0}`}
                        >
                          This date only
                        </span>
                      ) : quotaOverridesAvailable === false ? (
                        <span
                          className="badge shrink-0 rounded-lg bg-warn-surface text-warn border-warn/30 tabular-nums"
                          title="Per-date capacity is unavailable; the test default applies"
                        >
                          Per-date off · {quotaDefaults[t.label] ?? 0}
                        </span>
                      ) : (
                        <span
                          className="badge shrink-0 rounded-lg bg-soft text-muted border-line tabular-nums"
                          title="No override for this date: the test default applies"
                        >
                          Default {quotaDefaults[t.label] ?? 0}
                        </span>
                      )}
                      <span className="flex flex-wrap justify-end gap-1">
                        {onlineFull ? (
                          <span className="badge shrink-0 rounded-lg bg-danger text-white border-danger">
                            No online slots
                          </span>
                        ) : (
                          <span className="badge shrink-0 rounded-lg bg-soft text-brand border-brand/20 tabular-nums">
                            {onlineAvailable} online left
                          </span>
                        )}
                        {walkinFull ? (
                          <span className="badge shrink-0 rounded-lg bg-danger text-white border-danger">
                            No walk-in slots
                          </span>
                        ) : (
                          <span className="badge shrink-0 rounded-lg bg-warn-surface text-warn border-warn/20 tabular-nums">
                            {walkinAvailable} walk-in left
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <label className="min-w-0">
                        <span className="block text-xs font-semibold text-muted">
                          Maximum online
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={MAX_ONLINE_CAPACITY}
                          step={1}
                          inputMode="numeric"
                          value={quotaDrafts[t.label] ?? ''}
                          onChange={(e) => {
                            const value = e.target.value
                            setQuotaDrafts(prev => ({ ...prev, [t.label]: value }))
                            setQuotaSaved('')
                            setQuotaSaveError('')
                          }}
                          aria-label={`Maximum online capacity for ${t.label}`}
                          className="field field-sm mt-1 tabular-nums"
                        />
                      </label>
                      <label className="min-w-0">
                        <span className="block text-xs font-semibold text-muted">
                          Maximum walk-in
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={MAX_ONLINE_CAPACITY}
                          step={1}
                          inputMode="numeric"
                          value={quotaWalkinDrafts[t.label] ?? ''}
                          onChange={(e) => {
                            const value = e.target.value
                            setQuotaWalkinDrafts(prev => ({ ...prev, [t.label]: value }))
                            setQuotaSaved('')
                            setQuotaSaveError('')
                          }}
                          aria-label={`Maximum walk-in capacity for ${t.label}`}
                          className="field field-sm mt-1 tabular-nums"
                        />
                      </label>
                    </div>
                    <div className="mt-2 flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => void saveCapacity(t.label)}
                        disabled={saving || quotaLoading}
                        className="btn btn-sm btn-primary flex-1"
                      >
                        {saving ? 'Saving…' : `Save for ${quotaDate}`}
                      </button>
                      {quotaOverridden[t.label] && (
                        <button
                          type="button"
                          onClick={() => void clearDateCapacity(t.label)}
                          disabled={saving || quotaLoading}
                          title="Remove this date's override and use the test default"
                          className="btn btn-sm btn-secondary"
                        >
                          Use default
                        </button>
                      )}
                    </div>
                    <div className="mt-1.5 text-xs text-muted tabular-nums">
                      Online {booked}/{capacity} · Walk-in {walkins}/{walkinCapacity} · Total {total}
                    </div>
                    {capacity < booked && (
                      <p className="mt-1 text-xs font-semibold text-warn">
                        Online capacity is below current online bookings; no new online slots are available.
                      </p>
                    )}
                    {walkinCapacity < walkins && (
                      <p className="mt-1 text-xs font-semibold text-warn">
                        Walk-in capacity is below current walk-ins; no new walk-in slots are available.
                      </p>
                    )}
                    <div className="mt-2 space-y-1" aria-hidden="true">
                      <div className="h-1.5 rounded-full bg-line/60 overflow-hidden">
                        <div className={`h-full rounded-full ${onlineFull ? 'bg-danger' : pct <= 25 ? 'bg-warn' : 'bg-brand'}`} style={{ width: `${pct}%` }} />
                      </div>
                      <div className="h-1.5 rounded-full bg-line/60 overflow-hidden">
                        <div className={`h-full rounded-full ${walkinFull ? 'bg-danger' : walkinPct <= 25 ? 'bg-warn' : 'bg-ok'}`} style={{ width: `${walkinPct}%` }} />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* Search and Filter */}
        <div className="card p-4 sm:p-5 mb-6">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted w-4 h-4 pointer-events-none" />
              <input
                type="text"
                placeholder="Search last name, first name, or appointment ID..."
                value={searchTerm}
                onChange={(e) => { setPage(1); setSearchTerm(e.target.value) }}
                className="field field-sm pl-9"
              />
            </div>
            <div className="relative">
              <Filter className="absolute left-3 top-1/2 -translate-y-1/2 text-muted w-4 h-4 pointer-events-none" />
              <select
                value={facilityFilter}
                onChange={(e) => { setPage(1); setFacilityFilter(e.target.value) }}
                className="field field-sm pl-9 appearance-none"
              >
                <option value="">All Facilities</option>
                {HEALTH_FACILITIES.map(facility => (
                  <option key={facility} value={facility}>{facility}</option>
                ))}
              </select>
            </div>
            <div className="relative">
              <Calendar className="absolute left-3 top-1/2 -translate-y-1/2 text-muted w-4 h-4 pointer-events-none" />
              <input
                type="date"
                value={dateFilter}
                onChange={(e) => { setPage(1); setDateFilter(e.target.value) }}
                className="field field-sm pl-9"
              />
            </div>
            <div className="relative">
              <Clock className="absolute left-3 top-1/2 -translate-y-1/2 text-muted w-4 h-4 pointer-events-none" />
              <select
                value={statusFilter}
                onChange={(e) => { setPage(1); setStatusFilter(e.target.value) }}
                className="field field-sm pl-9 appearance-none"
              >
                <option value="">All Statuses</option>
                {APPOINTMENT_STATUSES.map(s => (
                  <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>
                ))}
              </select>
            </div>
          </div>
          {(dateFilter || statusFilter || searchTerm.trim() || facilityFilter) && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {searchTerm.trim() && (
                <button onClick={() => { setPage(1); setSearchTerm('') }} className="btn btn-sm btn-secondary rounded-lg">
                  Search &ldquo;{searchTerm.trim()}&rdquo; ✕
                </button>
              )}
              {facilityFilter && (
                <button onClick={() => { setPage(1); setFacilityFilter('') }} className="btn btn-sm btn-secondary rounded-lg max-w-full truncate">
                  {facilityFilter} ✕
                </button>
              )}
              {dateFilter && (
                <button onClick={() => { setPage(1); setDateFilter('') }} className="btn btn-sm btn-secondary rounded-lg">
                  Date {dateFilter} ✕
                </button>
              )}
              {statusFilter && (
                <button onClick={() => { setPage(1); setStatusFilter('') }} className="btn btn-sm btn-secondary rounded-lg capitalize">
                  Status {statusFilter} ✕
                </button>
              )}
              {yakapOnly && (
                <button onClick={() => { setPage(1); setYakapOnly(false) }} className="btn btn-sm btn-secondary rounded-lg bg-ok-surface text-ok border-ok/30 hover:bg-ok-surface/70">
                  YAKAP only ✕
                </button>
              )}
              <button
                onClick={() => { setPage(1); setDateFilter(todayLocal()) }}
                className="btn btn-sm btn-secondary rounded-lg text-brand border-brand/30 hover:bg-soft"
              >
                Today
              </button>
              <button
                onClick={() => { setPage(1); setSearchTerm(''); setFacilityFilter(''); setDateFilter(''); setStatusFilter(''); setYakapOnly(false) }}
                className="btn btn-sm btn-ghost rounded-lg text-muted hover:text-ink underline underline-offset-2"
              >
                Clear all
              </button>
            </div>
          )}
          <div className="mt-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-sm text-muted">
            <span className="tabular-nums">Showing {filteredAppointments.length} of {total} appointments (page {page})</span>
            <span className="inline-flex gap-2">
              <button
                onClick={() => { void fetchAppointments(page, debouncedSearch, facilityFilter, dateFilter, statusFilter, yakapOnly) }}
                disabled={loading}
                className="btn btn-sm btn-secondary"
              >
                {loading ? 'Loading…' : 'Refresh'}
              </button>
              <button
                onClick={() => setPage(p => Math.max(p - 1, 1))}
                disabled={page <= 1 || loading}
                className="btn btn-sm btn-secondary"
              >
                Prev
              </button>
              <button
                onClick={() => setPage(p => (filteredAppointments.length === PAGE_SIZE ? p + 1 : p))}
                disabled={filteredAppointments.length < PAGE_SIZE || loading}
                className="btn btn-sm btn-secondary"
              >
                Next
              </button>
            </span>
          </div>
        </div>

        {/* Appointments: cards on mobile */}
        <div className="space-y-3 md:hidden">
          {filteredAppointments.length === 0 ? (
            <div className="card p-8 text-center">
              <p className="font-semibold text-ink">No appointments found</p>
              <p className="text-sm text-muted mt-0.5">Try adjusting your search or filters.</p>
            </div>
          ) : (
            filteredAppointments.map((appointment) => (
              <div key={appointment.id} className="card p-4">
                <div className="flex justify-between items-start gap-2 mb-2">
                  <div>
                    <button
                      onClick={() => openDetails(appointment)}
                      className="font-semibold text-brand underline underline-offset-2 decoration-brand/30 text-left hover:text-brand-dark break-words"
                    >
                      {appointment.patient_name}
                    </button>
                    <p className="text-sm text-muted">Age {appointment.age}{appointment.birthdate ? ` · Born ${appointment.birthdate}` : ''}{appointment.contact_number ? ` · ${appointment.contact_number}` : ''}</p>
                  </div>
                  <span className="flex flex-col items-end gap-1 shrink-0">
                    <span className={`badge rounded-lg ${
                      appointment.yakap_registered
                        ? 'bg-ok-surface text-ok border-ok/30'
                        : 'bg-warn-surface text-warn border-warn/30'
                    }`}>
                      YAKAP {appointment.yakap_registered ? 'YES' : 'NO'}
                    </span>
                    <span className={`badge rounded-lg capitalize ${STATUS_STYLES[appointment.status]}`}>
                      {appointment.status}
                    </span>
                  </span>
                </div>
                <div className="space-y-1.5 text-sm text-muted">
                  <p className="flex items-center gap-1.5">
                    <Calendar className="w-4 h-4 text-muted" />
                    {formatDate(appointment.appointment_date)}
                  </p>
                  <p className="flex items-center gap-1.5">
                    <MapPin className="w-4 h-4 text-muted" />
                    {appointment.consultation_facility}
                  </p>
                  <p className="flex items-center gap-1.5">
                    <Clock className="w-4 h-4 text-muted" />
                    Booked {formatDateTime(appointment.created_at)}
                  </p>
                </div>
                <div className="mt-2 pt-2 border-t border-line">
                  <p className="text-xs font-semibold text-muted mb-1">Tests</p>
                  <div className="flex flex-wrap gap-1">
                    {appointment.selected_tests.map(test => (
                      <span key={test} className="badge rounded-lg bg-soft text-brand border-line">
                        {test}
                      </span>
                    ))}
                  </div>
                  <p className="mt-2 text-xs font-mono text-muted break-all">{appointment.id}</p>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Appointments Table (desktop) */}
        <div className="hidden md:block card overflow-hidden">
          <div className="slim-scroll overflow-auto max-h-[68vh]">
            <table className="table-auto w-full">
              <thead className="bg-page sticky top-0 z-[1] border-b border-line">
                <tr>
                  <th className="table-head">
                    <User className="inline w-4 h-4 mr-1" />
                    Patient
                  </th>
                  <th className="table-head">
                    Age
                  </th>
                  <th className="table-head">
                    Birthday
                  </th>
                  <th className="table-head">
                    <Calendar className="inline w-4 h-4 mr-1" />
                    Appointment Date
                  </th>
                  <th className="table-head">
                    <MapPin className="inline w-4 h-4 mr-1" />
                    Facility
                  </th>
                  <th className="table-head">
                    YAKAP
                  </th>
                  <th className="table-head">
                    Status
                  </th>
                  <th className="table-head">
                    Tests
                  </th>
                  <th className="table-head">
                    <Clock className="inline w-4 h-4 mr-1" />
                    Booked
                  </th>
                  <th className="table-head">
                    Appointment ID
                  </th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-line">
                {filteredAppointments.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-3 py-12 text-center">
                      <p className="font-semibold text-ink">No appointments found</p>
                      <p className="text-sm text-muted mt-0.5">Try adjusting your search or filters.</p>
                    </td>
                  </tr>
                ) : (
                  filteredAppointments.map((appointment) => (
                    <tr key={appointment.id} className="hover:bg-soft/60 transition-colors">
                      <td className="px-3 py-2.5 min-w-0">
                        <button
                          onClick={() => openDetails(appointment)}
                          className="text-sm font-semibold text-brand underline underline-offset-2 decoration-brand/30 hover:text-brand-dark text-left break-words"
                        >
                          {appointment.patient_name}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-sm text-muted tabular-nums">{appointment.age}</div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-sm text-muted tabular-nums">{appointment.birthdate || '—'}</div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-sm text-ink">{formatDate(appointment.appointment_date)}</div>
                      </td>
                      <td className="px-3 py-2.5 min-w-0">
                        <div className="text-sm text-muted max-w-[12rem] break-words" title={appointment.consultation_facility}>{appointment.consultation_facility}</div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className={`badge rounded-lg ${
                          appointment.yakap_registered
                            ? 'bg-ok-surface text-ok border-ok/30'
                            : 'bg-warn-surface text-warn border-warn/30'
                        }`}>
                          {appointment.yakap_registered ? 'YES' : 'NO'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className={`badge rounded-lg capitalize ${STATUS_STYLES[appointment.status]}`}>
                          {appointment.status}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 min-w-0">
                        <div className="text-sm text-muted max-w-[10rem] break-words" title={appointment.selected_tests.join(', ')}>
                          {appointment.selected_tests.join(', ')}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-sm text-muted">{formatDateTime(appointment.created_at)}</div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-sm font-mono text-ink" title={appointment.id}>{appointment.id.slice(0, 8)}…</div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Patient Detail Modal */}
        {selectedAppointment && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-navy/40 p-4"
            onClick={closeDetails}
          >
            <div
              className="panel w-full max-w-lg max-h-[90vh] overflow-y-auto slim-scroll animate-fade-up"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3 p-5 border-b border-line bg-white rounded-t-3xl sticky top-0 z-10">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-xl font-semibold text-ink break-words">{selectedAppointment.patient_name}</h2>
                    <span className={`badge rounded-lg capitalize ${STATUS_STYLES[selectedAppointment.status]}`}>
                      {selectedAppointment.status}
                    </span>
                  </div>
                  <p className="text-sm text-muted mt-0.5">Appointment Details</p>
                </div>
                <button
                  onClick={closeDetails}
                  className="btn btn-ghost p-2"
                  aria-label="Close details"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="flex items-start gap-2">
                    <User className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Last Name</p>
                      <p className="text-sm font-medium text-ink">{selectedAppointment.last_name || '—'}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <User className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">First Name</p>
                      <p className="text-sm font-medium text-ink">{selectedAppointment.first_name || '—'}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <User className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Middle Name</p>
                      <p className="text-sm font-medium text-ink">{selectedAppointment.middle_name || '—'}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Calendar className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Birthday</p>
                      <p className="text-sm font-medium text-ink">{selectedAppointment.birthdate ? `${selectedAppointment.birthdate} (Age ${selectedAppointment.age})` : `Age ${selectedAppointment.age}`}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Phone className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Contact Number</p>
                      <p className="text-sm font-medium text-ink">{selectedAppointment.contact_number || '—'}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Calendar className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Appointment Date</p>
                      <p className="text-sm font-medium text-ink">{formatDate(selectedAppointment.appointment_date)}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2 sm:col-span-2">
                    <MapPin className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Health Facility Where Consulted</p>
                      <p className="text-sm font-medium text-ink">{selectedAppointment.consultation_facility}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <HeartHandshake className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">YAKAP Registered</p>
                      <span className={`badge rounded-lg mt-0.5 ${
                        selectedAppointment.yakap_registered
                          ? 'bg-ok-surface text-ok border-ok/30'
                          : 'bg-warn-surface text-warn border-warn/30'
                      }`}>
                        {selectedAppointment.yakap_registered ? 'YES' : 'NO'}
                      </span>
                    </div>
                  </div>
                  {selectedAppointment.yakap_registered && selectedAppointment.yakap_facility && (
                    <div className="flex items-start gap-2">
                      <MapPin className="w-4 h-4 text-muted mt-0.5" />
                      <div>
                        <p className="text-xs font-semibold text-muted">YAKAP Facility</p>
                        <p className="text-sm font-medium text-ink">{selectedAppointment.yakap_facility}</p>
                      </div>
                    </div>
                  )}
                  <div className="flex items-start gap-2">
                    <Clock className="w-4 h-4 text-muted mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-muted">Booked At</p>
                      <p className="text-sm font-medium text-ink">{formatDateTime(selectedAppointment.created_at)}</p>
                    </div>
                  </div>
                </div>

                <div>
                  <p className="text-xs font-semibold text-muted mb-1.5 flex items-center gap-1">
                    <FlaskConical className="w-3.5 h-3.5" /> Laboratory Tests
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedAppointment.selected_tests.map(test => (
                      <span key={test} className="badge rounded-lg bg-soft text-brand border-line">
                        {test}
                      </span>
                    ))}
                  </div>
                </div>

                <div>
                  <p className="text-xs font-semibold text-muted mb-1.5">Status</p>
                  <div className="flex flex-wrap gap-1.5">
                    {APPOINTMENT_STATUSES.map(s => (
                      <button
                        key={s}
                        onClick={() => handleStatusChange(s)}
                        disabled={updatingStatus || selectedAppointment.status === s}
                        className={`btn btn-sm rounded-lg capitalize border disabled:opacity-60 ${
                          selectedAppointment.status === s
                            ? STATUS_STYLES[s] + ' border-transparent'
                            : 'bg-white text-muted border-line hover:bg-soft'
                        }`}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                  {updatingStatus && <p className="mt-1 text-xs text-muted">Updating…</p>}
                </div>

                {selectedAppointment.checked_in_at && (
                  <div className="p-3 bg-ok-surface border border-ok/30 rounded-xl text-sm text-ok">
                    Checked in: {formatDateTime(selectedAppointment.checked_in_at)}
                  </div>
                )}

                <div>
                  <p className="text-xs font-semibold text-muted mb-1 flex items-center gap-1">
                    <Hash className="w-3.5 h-3.5" /> Appointment ID
                  </p>
                  <p className="text-sm font-mono text-ink break-all">{selectedAppointment.id}</p>
                </div>

                {editing ? (
                  <div className="p-4 bg-page rounded-xl space-y-3">
                    <p className="text-sm font-semibold text-ink flex items-center gap-1.5">
                      <Pencil className="w-4 h-4" /> Edit appointment
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="text-xs font-semibold text-muted">Last name
                        <input value={editForm.last_name} onChange={(e) => setEditForm(f => ({ ...f, last_name: e.target.value }))} className="field field-sm mt-1" />
                      </label>
                      <label className="text-xs font-semibold text-muted">First name
                        <input value={editForm.first_name} onChange={(e) => setEditForm(f => ({ ...f, first_name: e.target.value }))} className="field field-sm mt-1" />
                      </label>
                      <label className="text-xs font-semibold text-muted">Middle name
                        <input value={editForm.middle_name} onChange={(e) => setEditForm(f => ({ ...f, middle_name: e.target.value }))} className="field field-sm mt-1" placeholder="Optional" />
                      </label>
                      <label className="text-xs font-semibold text-muted">Birthday
                        <input type="date" value={editForm.birthdate} onChange={(e) => setEditForm(f => ({ ...f, birthdate: e.target.value }))} className="field field-sm mt-1" />
                      </label>
                      <label className="text-xs font-semibold text-muted">Contact number
                        <input type="tel" value={editForm.contact_number} onChange={(e) => setEditForm(f => ({ ...f, contact_number: e.target.value }))} className="field field-sm mt-1" placeholder="e.g. 0917 123 4567" />
                      </label>
                      <label className="text-xs font-semibold text-muted">Facility
                        <select value={editForm.consultation_facility} onChange={(e) => setEditForm(f => ({ ...f, consultation_facility: e.target.value }))} className="field field-sm mt-1">
                          {HEALTH_FACILITIES.map(f => (<option key={f} value={f}>{f}</option>))}
                        </select>
                      </label>
                      <label className="text-xs font-semibold text-muted">Date
                        <input type="date" value={editForm.appointment_date} onChange={(e) => setEditForm(f => ({ ...f, appointment_date: e.target.value }))} className="field field-sm mt-1" />
                      </label>
                    </div>
                    {editError && <p className="text-sm text-danger">{editError}</p>}
                    <div className="flex gap-2">
                      <button onClick={handleSaveEdit} disabled={savingEdit} className="btn btn-primary flex-1">
                        {savingEdit ? 'Saving…' : 'Save changes'}
                      </button>
                      <button onClick={() => setEditing(false)} disabled={savingEdit} className="btn btn-secondary flex-1">
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}

                {deleteError && (
                  <div className="p-3 bg-danger-surface border border-danger/30 rounded-xl text-sm text-danger" role="alert">
                    {deleteError}
                  </div>
                )}
              </div>

              <div className="flex flex-col sm:flex-row gap-3 p-5 border-t border-line">
                {confirmingDelete ? (
                  <>
                    <button
                      onClick={handleDelete}
                      disabled={deleting}
                      className="btn btn-danger flex-1"
                    >
                      <Trash2 className="w-4 h-4 mr-2" />
                      {deleting ? 'Deleting…' : 'Confirm Delete'}
                    </button>
                    <button
                      onClick={() => setConfirmingDelete(false)}
                      disabled={deleting}
                      className="btn btn-secondary flex-1"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      onClick={openEdit}
                      className="btn btn-secondary flex-1"
                    >
                      <Pencil className="w-4 h-4 mr-2" />
                      Edit
                    </button>
                    <button
                      onClick={() => setConfirmingDelete(true)}
                      className="btn btn-danger flex-1"
                    >
                      <Trash2 className="w-4 h-4 mr-2" />
                      Delete Record
                    </button>
                    <button
                      onClick={closeDetails}
                      className="btn btn-secondary flex-1"
                    >
                      Close
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}
        {showWalkin && (
          <WalkinModal
            onClose={() => setShowWalkin(false)}
            onCreated={() => {
              setPage(1)
              void fetchAppointments(1, debouncedSearch, facilityFilter, dateFilter, statusFilter, yakapOnly)
            }}
          />
        )}
        {showBlockDate && <BlockedDatesModal onClose={() => setShowBlockDate(false)} />}
      </div>
    </div>
  )
}