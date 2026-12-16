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
    ? 'bg-warn-surface text-warn border-warn/30'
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
        className="btn btn-ghost btn-sm mb-4 px-2 text-muted hover:text-ink"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to dashboard
      </button>

      <div className="card p-5 sm:p-6 mb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold tracking-tight text-navy">Manage admins</h2>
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
            className="btn btn-primary"
          >
            <UserPlus className="w-4 h-4" />
            {showCreate ? 'Cancel' : 'Create admin'}
          </button>
        </div>

        {showCreate && (
          <form onSubmit={handleCreate} className="mt-4 pt-4 border-t border-line space-y-3">
            <div className="grid sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="new-admin-name" className="label">
                  Full name
                </label>
                <input
                  id="new-admin-name"
                  type="text"
                  required
                  maxLength={100}
                  value={createForm.fullName}
                  onChange={(e) => setCreateForm((f) => ({ ...f, fullName: e.target.value }))}
                  className="field"
                  placeholder="Maria Santos"
                />
              </div>
              <div>
                <label htmlFor="new-admin-username" className="label">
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
                  className="field"
                  placeholder="maria.santos"
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="new-admin-email" className="label">
                  Email address
                </label>
                <input
                  id="new-admin-email"
                  type="email"
                  required
                  value={createForm.email}
                  onChange={(e) => setCreateForm((f) => ({ ...f, email: e.target.value }))}
                  className="field"
                  placeholder="staff@cho.gov.ph"
                />
              </div>
              <div>
                <label htmlFor="new-admin-password" className="label">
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
                  className="field"
                  placeholder="At least 12 characters"
                />
              </div>
              <div>
                <label htmlFor="new-admin-confirm" className="label">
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
                  className="field"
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
                className="btn btn-primary"
              >
                {creating ? 'Creating…' : 'Create admin'}
              </button>
            </div>
          </form>
        )}
      </div>

      {notice && (
        <div className="p-3 bg-ok-surface border border-ok/30 rounded-xl mb-4" role="status">
          <p className="text-sm text-ok">{notice}</p>
        </div>
      )}

      {oneTime && (
        <div className="card p-5 mb-4" role="status">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-semibold text-warn">Temporary password reset</h3>
              <p className="text-sm text-muted mt-1">
                Copy this password now. It is shown only once and cannot be recovered.
                Share it securely with the recipient and require them to change it at
                first login.
              </p>
            </div>
            <button
              type="button"
              onClick={clearOneTime}
              className="btn btn-sm btn-secondary"
            >
              Done
            </button>
          </div>
          <div className="mt-3 grid sm:grid-cols-2 gap-2">
            <div className="rounded-xl border border-line bg-white px-3 py-2">
              <p className="text-xs font-semibold text-muted">Email</p>
              <p className="text-sm font-medium text-ink break-all">{oneTime.email}</p>
            </div>
            <div className="rounded-xl border border-line bg-white px-3 py-2">
              <p className="text-xs font-semibold text-muted">
                Temporary password
              </p>
              <p className="text-sm font-mono font-semibold text-ink break-all">{oneTime.password}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={copyCredential}
            className="btn btn-sm btn-secondary mt-3"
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

      <div className="card overflow-hidden">
        <div className="px-5 py-4 border-b border-line flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold text-navy">Admin accounts</h3>
          <span className="text-xs font-semibold text-muted whitespace-nowrap">
            {filteredUsers.length} of {users.length}
          </span>
        </div>

        <div className="px-4 sm:px-5 py-3 border-b border-line grid gap-2 sm:grid-cols-[1fr_auto_auto]">
          <div className="relative">
            <Search className="w-4 h-4 text-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(1)
              }}
              placeholder="Search name, username or email"
              aria-label="Search admins"
              className="field field-sm pl-9 pr-3"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as typeof statusFilter)
              setPage(1)
            }}
            aria-label="Filter by status"
            className="field field-sm"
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
            className="field field-sm"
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
              className="btn btn-sm btn-secondary"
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
                          className={`badge rounded-lg ${roleBadgeClass(user.role)}`}
                        >
                          {roleLabel(user.role)}
                        </span>
                        {isSelf && (
                          <span className="badge rounded-lg bg-brand/10 text-brand border-brand/20">
                            You
                          </span>
                        )}
                        <span
                          className={`badge rounded-lg ${
                            user.isActive
                              ? 'bg-ok-surface text-ok border-ok/30'
                              : 'bg-danger-surface text-danger border-danger/30'
                          }`}
                        >
                          {user.isActive ? 'Active' : 'Inactive'}
                        </span>
                        {user.mustChangePassword && (
                          <span className="badge rounded-lg bg-warn-surface text-warn border-warn/30">
                            Temp password
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted mt-1 break-all">
                        {user.username ? `@${user.username} · ` : ''}
                        {user.email}
                      </p>
                      <p className="text-xs text-muted mt-1">
                        Created {formatDate(user.createdAt)} · Last login {formatDate(user.lastLoginAt)}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => (editing ? setEditingEmail(null) : startEdit(user))}
                        disabled={saving}
                        className="btn btn-sm btn-secondary"
                      >
                        <Pencil className="w-4 h-4" />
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
                            className="btn btn-sm btn-secondary"
                          >
                            <KeyRound className="w-4 h-4" />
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
                            className={`btn btn-sm btn-secondary ${
                              user.isActive
                                ? 'text-danger hover:bg-danger-surface hover:border-danger/40'
                                : 'text-ok hover:bg-ok-surface hover:border-ok/40'
                            }`}
                          >
                            {user.isActive ? (
                              <>
                                <UserX className="w-4 h-4" />
                                Deactivate
                              </>
                            ) : (
                              <>
                                <UserCheck className="w-4 h-4" />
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
                      className="mt-3 p-3 rounded-xl border border-line bg-soft grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                    >
                      <div>
                        <label
                          htmlFor={`edit-name-${user.email}`}
                          className="label"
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
                          className="field field-sm"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor={`edit-username-${user.email}`}
                          className="label"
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
                          className="field field-sm"
                        />
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="submit"
                          disabled={saving}
                          className="btn btn-sm btn-primary"
                        >
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingEmail(null)}
                          disabled={saving}
                          className="btn btn-sm btn-secondary"
                        >
                          <X className="w-4 h-4" />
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
                          className="btn btn-sm btn-danger"
                        >
                          {saving ? 'Working…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmAction(null)}
                          disabled={saving}
                          className="btn btn-sm btn-secondary"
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
              className="btn btn-sm btn-secondary"
            >
              Previous
            </button>
            <span className="text-xs font-semibold text-muted whitespace-nowrap">
              Page {currentPage} of {pageCount}
            </span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
              disabled={currentPage >= pageCount}
              className="btn btn-sm btn-secondary"
            >
              Next
            </button>
          </div>
        )}
      </div>

      <div className="card mt-4">
        <div className="px-5 py-4 border-b border-line flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold text-navy">
            {showAudit ? 'Audit logs' : 'Recent admin activity'}
          </h3>
          <button
            type="button"
            onClick={() => {
              const next = !showAudit
              setShowAudit(next)
              if (next) void loadAudit()
            }}
            className="btn btn-sm btn-secondary text-brand"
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
              className="btn btn-sm btn-secondary"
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
                    <p className="text-xs font-semibold text-muted mt-0.5">IP {entry.ipAddress}</p>
                  )}
                </div>
                <p className="text-xs font-semibold text-muted whitespace-nowrap">{formatDate(entry.createdAt)}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
