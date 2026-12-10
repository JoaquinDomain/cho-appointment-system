'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  Check,
  Copy,
  KeyRound,
  Pencil,
  Search,
  UserCheck,
  UserPlus,
  UserX,
  X,
} from 'lucide-react'

type AdminRole = 'admin' | 'superadmin'

interface AdminUser {
  email: string
  fullName: string
  username: string | null
  role: AdminRole
  isActive: boolean
  mustChangePassword: boolean
  lastLoginAt: string | null
  createdAt: string | null
}

interface AuditEntry {
  id: number
  actorEmail: string
  action: string
  targetEmail: string
  details: string
  ipAddress: string
  createdAt: string
}

interface OneTimeCredential {
  email: string
  password: string
}

interface AdminManagementProps {
  currentEmail: string
  onClose: () => void
}

interface UsersResponse {
  users?: AdminUser[]
  activity?: AuditEntry[]
  error?: string
}

interface AuditResponse {
  entries?: AuditEntry[]
  error?: string
}

interface MutationResponse {
  user?: AdminUser
  temporaryPassword?: string
  error?: string
}

const PAGE_SIZE = 8

const ACTION_LABELS: Record<string, string> = {
  'admin.created': 'created an admin',
  'admin.updated': 'updated an admin',
  'admin.deactivated': 'deactivated',
  'admin.reactivated': 'reactivated',
  'admin.password_reset': 'reset the password of',
  'admin.password_changed': 'changed their own password',
  'superadmin.provisioned': 'provisioned the initial superadmin',
  'superadmin.promoted': 'promoted an admin to superadmin',
  'superadmin.password_rotated': 'rotated the superadmin password',
}

function formatDate(value: string | null): string {
  if (!value) return 'Never'
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  const date = new Date(normalized)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function displayName(user: AdminUser): string {
  return user.fullName || user.email
}

function roleLabel(role: AdminRole): string {
  return role === 'superadmin' ? 'Super Admin' : 'Admin'
}

function roleBadgeClass(role: AdminRole): string {
  return role === 'superadmin'
    ? 'bg-amber-50 text-amber-800 border-amber-200'
    : 'bg-page text-muted border-line'
}

const emptyCreate = {
  fullName: '',
  username: '',
  email: '',
  password: '',
  confirmPassword: '',
}

export default function AdminManagement({ currentEmail, onClose }: AdminManagementProps) {
  const [users, setUsers] = useState<AdminUser[]>([])
  const [activity, setActivity] = useState<AuditEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [createForm, setCreateForm] = useState(emptyCreate)
  const [creating, setCreating] = useState(false)
  const [savingEmail, setSavingEmail] = useState<string | null>(null)
  const [oneTime, setOneTime] = useState<OneTimeCredential | null>(null)
  const [copied, setCopied] = useState(false)
  const [confirmAction, setConfirmAction] = useState<{
    email: string
    action: 'reset' | 'deactivate'
  } | null>(null)
  const [editingEmail, setEditingEmail] = useState<string | null>(null)
  const [editForm, setEditForm] = useState({ fullName: '', username: '' })
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all')
  const [roleFilter, setRoleFilter] = useState<'all' | 'admin' | 'superadmin'>('all')
  const [page, setPage] = useState(1)
  const [showAudit, setShowAudit] = useState(false)
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([])
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditError, setAuditError] = useState('')

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/users', { credentials: 'same-origin' })
      const json = (await res.json().catch(() => ({}))) as UsersResponse
      if (!res.ok) throw new Error(json.error ?? 'Failed to load admin accounts.')
      setUsers(Array.isArray(json.users) ? json.users : [])
      setActivity(Array.isArray(json.activity) ? json.activity : [])
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load admin accounts.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const loadAudit = useCallback(async () => {
    setAuditLoading(true)
    setAuditError('')
    try {
      const res = await fetch('/api/admin/audit-logs?limit=100', {
        credentials: 'same-origin',
      })
      const json = (await res.json().catch(() => ({}))) as AuditResponse
      if (!res.ok) throw new Error(json.error ?? 'Failed to load audit logs.')
      setAuditEntries(Array.isArray(json.entries) ? json.entries : [])
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Failed to load audit logs.')
    } finally {
      setAuditLoading(false)
    }
  }, [])

  const filteredUsers = useMemo(() => {
    const query = search.trim().toLowerCase()
    return users.filter((user) => {
      if (statusFilter === 'active' && !user.isActive) return false
      if (statusFilter === 'inactive' && user.isActive) return false
      if (roleFilter !== 'all' && user.role !== roleFilter) return false
      if (!query) return true
      return `${displayName(user)} ${user.username ?? ''} ${user.email}`
        .toLowerCase()
        .includes(query)
    })
  }, [users, search, statusFilter, roleFilter])

  const pageCount = Math.max(1, Math.ceil(filteredUsers.length / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const visibleUsers = filteredUsers.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE
  )

  const clearOneTime = useCallback(() => {
    setOneTime(null)
    setCopied(false)
  }, [])

  useEffect(() => {
    return () => {
      setOneTime(null)
      setCopied(false)
    }
  }, [])

  const showCredential = (email: string, password: string) => {
    setOneTime({ email, password })
    setCopied(false)
  }

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault()
    clearOneTime()
    setActionError('')
    setNotice('')

    if (createForm.password.length < 12) {
      setActionError('Password must be at least 12 characters.')
      return
    }
    if (createForm.password !== createForm.confirmPassword) {
      setActionError('Passwords do not match.')
      return
    }

    setCreating(true)
    try {
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          full_name: createForm.fullName,
          username: createForm.username,
          email: createForm.email,
          password: createForm.password,
          confirm_password: createForm.confirmPassword,
        }),
      })
      const json = (await res.json().catch(() => ({}))) as MutationResponse
      if (!res.ok) throw new Error(json.error ?? 'Failed to create the admin account.')
      setCreateForm(emptyCreate)
      setShowCreate(false)
      setNotice(
        `Admin account created for ${json.user?.email ?? createForm.email}. Share the username/email and password securely.`
      )
      await load()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create the admin account.')
    } finally {
      setCreating(false)
    }
  }

  const startEdit = (user: AdminUser) => {
    clearOneTime()
    setEditingEmail(user.email)
    setEditForm({ fullName: user.fullName || '', username: user.username || '' })
    setActionError('')
    setNotice('')
  }

  const handleEditSave = async (event: React.FormEvent, email: string) => {
    event.preventDefault()
    clearOneTime()
    setSavingEmail(email)
    setActionError('')
    setNotice('')
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(email)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          full_name: editForm.fullName,
          username: editForm.username,
        }),
      })
      const json = (await res.json().catch(() => ({}))) as MutationResponse
      if (!res.ok) throw new Error(json.error ?? 'Failed to update the admin account.')
      setEditingEmail(null)
      setNotice(`Updated ${json.user?.email ?? email}.`)
      await load()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update the admin account.')
    } finally {
      setSavingEmail(null)
    }
  }

  const handleSetActive = async (email: string, isActive: boolean) => {
    clearOneTime()
    setSavingEmail(email)
    setActionError('')
    setNotice('')
    setConfirmAction(null)
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(email)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ is_active: isActive }),
      })
      const json = (await res.json().catch(() => ({}))) as MutationResponse
      if (!res.ok) throw new Error(json.error ?? 'Failed to update the admin account.')
      setNotice(`${isActive ? 'Reactivated' : 'Deactivated'} ${json.user?.email ?? email}.`)
      await load()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update the admin account.')
    } finally {
      setSavingEmail(null)
    }
  }

  const handleReset = async (email: string) => {
    clearOneTime()
    setSavingEmail(email)
    setActionError('')
    setNotice('')
    setConfirmAction(null)
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(email)}/reset-password`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const json = (await res.json().catch(() => ({}))) as MutationResponse
      if (!res.ok) throw new Error(json.error ?? 'Failed to reset the password.')
      if (json.temporaryPassword) {
        showCredential(email, json.temporaryPassword)
      }
      setNotice(`Password reset for ${email}. Existing sessions were revoked.`)
      await load()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to reset the password.')
    } finally {
      setSavingEmail(null)
    }
  }

  const copyCredential = async () => {
    if (!oneTime) return
    try {
      await navigator.clipboard.writeText(`${oneTime.email}\n${oneTime.password}`)
      setCopied(true)
    } catch {
      setActionError('Could not copy automatically. Select the password and copy it manually.')
    }
  }

  const auditList = showAudit ? auditEntries : activity

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
      <button
        type="button"
        onClick={() => {
          clearOneTime()
          onClose()
        }}
        className="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-ink transition-colors mb-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 rounded-md px-1 py-0.5"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to dashboard
      </button>

      <div className="bg-white border border-line rounded-2xl shadow-sm p-5 sm:p-6 mb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-extrabold tracking-tight text-navy">Manage admins</h2>
            <p className="text-sm text-muted mt-1">
              Create admin accounts, edit profiles, reset passwords and control access.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              clearOneTime()
              setShowCreate((open) => !open)
              setActionError('')
              setNotice('')
            }}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-brand text-white text-sm font-semibold rounded-xl hover:bg-brand-dark transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2"
          >
            <UserPlus className="w-4 h-4" />
            {showCreate ? 'Cancel' : 'Create admin'}
          </button>
        </div>

        {showCreate && (
          <form onSubmit={handleCreate} className="mt-4 pt-4 border-t border-line space-y-3">
            <div className="grid sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="new-admin-name" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Full name
                </label>
                <input
                  id="new-admin-name"
                  type="text"
                  required
                  maxLength={100}
                  value={createForm.fullName}
                  onChange={(e) => setCreateForm((f) => ({ ...f, fullName: e.target.value }))}
                  className="w-full px-4 py-2.5 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20"
                  placeholder="Maria Santos"
                />
              </div>
              <div>
                <label htmlFor="new-admin-username" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Username
                </label>
                <input
                  id="new-admin-username"
                  type="text"
                  required
                  minLength={3}
                  maxLength={64}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={createForm.username}
                  onChange={(e) => setCreateForm((f) => ({ ...f, username: e.target.value }))}
                  className="w-full px-4 py-2.5 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20"
                  placeholder="maria.santos"
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="new-admin-email" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Email address
                </label>
                <input
                  id="new-admin-email"
                  type="email"
                  required
                  value={createForm.email}
                  onChange={(e) => setCreateForm((f) => ({ ...f, email: e.target.value }))}
                  className="w-full px-4 py-2.5 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20"
                  placeholder="staff@cho.gov.ph"
                />
              </div>
              <div>
                <label htmlFor="new-admin-password" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Password
                </label>
                <input
                  id="new-admin-password"
                  type="password"
                  required
                  minLength={12}
                  autoComplete="new-password"
                  value={createForm.password}
                  onChange={(e) => setCreateForm((f) => ({ ...f, password: e.target.value }))}
                  className="w-full px-4 py-2.5 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20"
                  placeholder="At least 12 characters"
                />
              </div>
              <div>
                <label htmlFor="new-admin-confirm" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Confirm password
                </label>
                <input
                  id="new-admin-confirm"
                  type="password"
                  required
                  minLength={12}
                  autoComplete="new-password"
                  value={createForm.confirmPassword}
                  onChange={(e) =>
                    setCreateForm((f) => ({ ...f, confirmPassword: e.target.value }))
                  }
                  className="w-full px-4 py-2.5 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20"
                  placeholder="Re-enter the password"
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted">
                New accounts are always created as <strong>Admin</strong>. Roles cannot be
                chosen here.
              </p>
              <button
                type="submit"
                disabled={creating}
                className="px-4 py-2.5 min-h-[44px] bg-navy text-white text-sm font-semibold rounded-xl hover:bg-navy/90 transition-colors disabled:bg-disabled disabled:text-disabled-text disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
              >
                {creating ? 'Creating…' : 'Create admin'}
              </button>
            </div>
          </form>
        )}
      </div>

      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl mb-4" role="status">
          <p className="text-sm text-emerald-800">{notice}</p>
        </div>
      )}

      {oneTime && (
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-5 mb-4" role="status">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-bold text-amber-900">Temporary password reset</h3>
              <p className="text-sm text-amber-800 mt-1">
                Copy this password now. It is shown only once and cannot be recovered.
                Share it securely with the recipient and require them to change it at
                first login.
              </p>
            </div>
            <button
              type="button"
              onClick={clearOneTime}
              className="px-3 py-1.5 text-sm font-semibold text-amber-900 bg-white/70 border border-amber-300 rounded-lg hover:bg-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/40"
            >
              Done
            </button>
          </div>
          <div className="mt-3 grid sm:grid-cols-2 gap-2">
            <div className="bg-white rounded-xl border border-amber-200 px-3 py-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Email</p>
              <p className="text-sm font-medium text-ink break-all">{oneTime.email}</p>
            </div>
            <div className="bg-white rounded-xl border border-amber-200 px-3 py-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                Temporary password
              </p>
              <p className="text-sm font-mono font-semibold text-ink break-all">{oneTime.password}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={copyCredential}
            className="mt-3 inline-flex items-center gap-1.5 px-3 py-2 text-sm font-semibold text-amber-900 bg-white border border-amber-300 rounded-lg hover:bg-amber-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/40"
          >
            {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            {copied ? 'Copied' : 'Copy email and password'}
          </button>
        </div>
      )}

      {actionError && (
        <div className="p-3 bg-danger-surface border border-danger/30 rounded-xl mb-4" role="alert">
          <p className="text-sm text-danger">{actionError}</p>
        </div>
      )}

      <div className="bg-white border border-line rounded-2xl shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-line flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-bold text-navy">Admin accounts</h3>
          <span className="text-xs text-muted">
            {filteredUsers.length} of {users.length}
          </span>
        </div>

        <div className="px-4 sm:px-5 py-3 border-b border-line grid gap-2 sm:grid-cols-[1fr_auto_auto]">
          <div className="relative">
            <Search className="w-4 h-4 text-faint absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(1)
              }}
              placeholder="Search name, username or email"
              aria-label="Search admins"
              className="w-full pl-9 pr-3 py-2 border border-line rounded-xl text-sm text-ink bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as typeof statusFilter)
              setPage(1)
            }}
            aria-label="Filter by status"
            className="px-3 py-2 border border-line rounded-xl text-sm text-ink bg-white outline-none focus:border-brand focus:ring-2 focus:ring-brand/20"
          >
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
          <select
            value={roleFilter}
            onChange={(e) => {
              setRoleFilter(e.target.value as typeof roleFilter)
              setPage(1)
            }}
            aria-label="Filter by role"
            className="px-3 py-2 border border-line rounded-xl text-sm text-ink bg-white outline-none focus:border-brand focus:ring-2 focus:ring-brand/20"
          >
            <option value="all">All roles</option>
            <option value="admin">Admin</option>
            <option value="superadmin">Super Admin</option>
          </select>
        </div>

        {loading ? (
          <div className="p-8 flex justify-center">
            <div
              className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand"
              role="status"
              aria-label="Loading admins"
            />
          </div>
        ) : error ? (
          <div className="p-5">
            <div className="p-3 bg-danger-surface border border-danger/30 rounded-xl mb-3" role="alert">
              <p className="text-sm text-danger">{error}</p>
            </div>
            <button
              type="button"
              onClick={() => void load()}
              className="px-3 py-2 text-sm font-semibold text-brand hover:text-brand-dark transition-colors"
            >
              Try again
            </button>
          </div>
        ) : filteredUsers.length === 0 ? (
          <p className="p-5 text-sm text-muted">No admin accounts match these filters.</p>
        ) : (
          <ul className="divide-y divide-line">
            {visibleUsers.map((user) => {
              const isSelf = user.email === currentEmail
              const saving = savingEmail === user.email
              const confirming = confirmAction?.email === user.email
              const editing = editingEmail === user.email
              return (
                <li key={user.email} className="p-4 sm:p-5">
                  <div className="flex flex-col lg:flex-row lg:items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-semibold text-navy break-all">{displayName(user)}</p>
                        <span
                          className={`px-2 py-0.5 text-[11px] font-bold rounded-full border ${roleBadgeClass(user.role)}`}
                        >
                          {roleLabel(user.role)}
                        </span>
                        {isSelf && (
                          <span className="px-2 py-0.5 text-[11px] font-bold rounded-full bg-brand/10 text-brand border border-brand/20">
                            You
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 text-[11px] font-bold rounded-full border ${
                            user.isActive
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-danger-surface text-danger border-danger/30'
                          }`}
                        >
                          {user.isActive ? 'Active' : 'Inactive'}
                        </span>
                        {user.mustChangePassword && (
                          <span className="px-2 py-0.5 text-[11px] font-bold rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                            Temp password
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted mt-1 break-all">
                        {user.username ? `@${user.username} · ` : ''}
                        {user.email}
                      </p>
                      <p className="text-xs text-faint mt-1">
                        Created {formatDate(user.createdAt)} · Last login {formatDate(user.lastLoginAt)}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => (editing ? setEditingEmail(null) : startEdit(user))}
                        disabled={saving}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-ink bg-page border border-line rounded-lg hover:bg-line/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                        Edit
                      </button>
                      {!isSelf && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              clearOneTime()
                              setActionError('')
                              setNotice('')
                              setConfirmAction({ email: user.email, action: 'reset' })
                            }}
                            disabled={saving}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-ink bg-page border border-line rounded-lg hover:bg-line/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            Reset password
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (user.isActive) {
                                clearOneTime()
                                setActionError('')
                                setNotice('')
                                setConfirmAction({ email: user.email, action: 'deactivate' })
                              } else {
                                void handleSetActive(user.email, true)
                              }
                            }}
                            disabled={saving}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30 ${
                              user.isActive
                                ? 'text-danger bg-danger-surface border-danger/30 hover:bg-danger/10'
                                : 'text-emerald-800 bg-emerald-50 border-emerald-200 hover:bg-emerald-100'
                            }`}
                          >
                            {user.isActive ? (
                              <>
                                <UserX className="w-3.5 h-3.5" />
                                Deactivate
                              </>
                            ) : (
                              <>
                                <UserCheck className="w-3.5 h-3.5" />
                                Reactivate
                              </>
                            )}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {editing && (
                    <form
                      onSubmit={(event) => void handleEditSave(event, user.email)}
                      className="mt-3 p-3 rounded-xl border border-line bg-page/60 grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                    >
                      <div>
                        <label
                          htmlFor={`edit-name-${user.email}`}
                          className="block text-[11px] font-semibold uppercase tracking-wide text-muted mb-1"
                        >
                          Full name
                        </label>
                        <input
                          id={`edit-name-${user.email}`}
                          type="text"
                          required
                          maxLength={100}
                          value={editForm.fullName}
                          onChange={(e) =>
                            setEditForm((f) => ({ ...f, fullName: e.target.value }))
                          }
                          className="w-full px-3 py-2 border border-line rounded-lg text-sm text-ink bg-white outline-none focus:border-brand focus:ring-2 focus:ring-brand/20"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor={`edit-username-${user.email}`}
                          className="block text-[11px] font-semibold uppercase tracking-wide text-muted mb-1"
                        >
                          Username
                        </label>
                        <input
                          id={`edit-username-${user.email}`}
                          type="text"
                          required
                          minLength={3}
                          maxLength={64}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={editForm.username}
                          onChange={(e) =>
                            setEditForm((f) => ({ ...f, username: e.target.value }))
                          }
                          className="w-full px-3 py-2 border border-line rounded-lg text-sm text-ink bg-white outline-none focus:border-brand focus:ring-2 focus:ring-brand/20"
                        />
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="submit"
                          disabled={saving}
                          className="px-3 py-2 text-xs font-bold text-white bg-brand rounded-lg hover:bg-brand-dark disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                        >
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingEmail(null)}
                          disabled={saving}
                          className="inline-flex items-center gap-1 px-3 py-2 text-xs font-semibold text-muted bg-white border border-line rounded-lg hover:text-ink disabled:opacity-50 transition-colors"
                        >
                          <X className="w-3.5 h-3.5" />
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}

                  {confirming && confirmAction && (
                    <div className="mt-3 p-3 rounded-xl border border-danger/30 bg-danger-surface">
                      <p className="text-sm text-danger">
                        {confirmAction.action === 'reset'
                          ? `Reset the password for ${user.email}? Their current sessions will be signed out.`
                          : `Deactivate ${user.email}? They will be signed out and unable to sign in.`}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            if (confirmAction.action === 'reset') {
                              void handleReset(user.email)
                            } else {
                              void handleSetActive(user.email, false)
                            }
                          }}
                          disabled={saving}
                          className="px-3 py-1.5 text-xs font-bold text-white bg-danger rounded-lg hover:bg-danger/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                        >
                          {saving ? 'Working…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmAction(null)}
                          disabled={saving}
                          className="px-3 py-1.5 text-xs font-semibold text-muted bg-white border border-line rounded-lg hover:text-ink disabled:opacity-50 transition-colors"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {pageCount > 1 && (
          <div className="px-5 py-3 border-t border-line flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={currentPage <= 1}
              className="px-3 py-1.5 text-xs font-semibold text-ink bg-page border border-line rounded-lg hover:bg-line/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              Previous
            </button>
            <span className="text-xs text-muted">
              Page {currentPage} of {pageCount}
            </span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
              disabled={currentPage >= pageCount}
              className="px-3 py-1.5 text-xs font-semibold text-ink bg-page border border-line rounded-lg hover:bg-line/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              Next
            </button>
          </div>
        )}
      </div>

      <div className="bg-white border border-line rounded-2xl shadow-sm mt-4">
        <div className="px-5 py-4 border-b border-line flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-bold text-navy">
            {showAudit ? 'Audit logs' : 'Recent admin activity'}
          </h3>
          <button
            type="button"
            onClick={() => {
              const next = !showAudit
              setShowAudit(next)
              if (next) void loadAudit()
            }}
            className="px-3 py-1.5 text-xs font-semibold text-brand bg-brand/5 border border-brand/20 rounded-lg hover:bg-brand/10 transition-colors"
          >
            {showAudit ? 'Show recent' : 'View audit logs'}
          </button>
        </div>

        {showAudit && auditLoading ? (
          <div className="p-6 flex justify-center">
            <div
              className="animate-spin rounded-full h-6 w-6 border-b-2 border-brand"
              role="status"
              aria-label="Loading audit logs"
            />
          </div>
        ) : showAudit && auditError ? (
          <div className="p-5">
            <div className="p-3 bg-danger-surface border border-danger/30 rounded-xl mb-3" role="alert">
              <p className="text-sm text-danger">{auditError}</p>
            </div>
            <button
              type="button"
              onClick={() => void loadAudit()}
              className="px-3 py-2 text-sm font-semibold text-brand hover:text-brand-dark transition-colors"
            >
              Try again
            </button>
          </div>
        ) : auditList.length === 0 ? (
          <p className="p-5 text-sm text-muted">No admin activity recorded yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {auditList.map((entry) => (
              <li
                key={entry.id}
                className="px-5 py-3 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1"
              >
                <div className="min-w-0">
                  <p className="text-sm text-ink">
                    <span className="font-semibold break-all">{entry.actorEmail}</span>{' '}
                    {ACTION_LABELS[entry.action] ?? entry.action}
                    {entry.targetEmail && entry.actorEmail !== entry.targetEmail && (
                      <span className="break-all"> {entry.targetEmail}</span>
                    )}
                  </p>
                  {entry.details && (
                    <p className="text-xs text-muted mt-0.5 break-all">{entry.details}</p>
                  )}
                  {entry.ipAddress && (
                    <p className="text-[11px] text-faint mt-0.5">IP {entry.ipAddress}</p>
                  )}
                </div>
                <p className="text-xs text-faint whitespace-nowrap">{formatDate(entry.createdAt)}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
