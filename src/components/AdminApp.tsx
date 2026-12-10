'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { ShieldCheck, QrCode, LayoutDashboard, LogOut, ArrowLeft, Users, KeyRound } from 'lucide-react'
import AdminDashboard from '@/components/AdminDashboard'
import AdminManagement from '@/components/AdminManagement'
import ChangePasswordModal from '@/components/ChangePasswordModal'
import SiteQRPoster from '@/components/SiteQRPoster'

export default function AdminApp() {
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  const [checkingSession, setCheckingSession] = useState(true)
  const [email, setEmail] = useState('')
  const [fullName, setFullName] = useState('')
  const [username, setUsername] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [showPoster, setShowPoster] = useState(false)
  const [role, setRole] = useState<'admin' | 'superadmin'>('admin')
  const [mustChangePassword, setMustChangePassword] = useState(false)
  const [showManageAdmins, setShowManageAdmins] = useState(false)
  const [showChangePassword, setShowChangePassword] = useState(false)

  // Session lives in an httpOnly cookie issued by /api/admin/login (MySQL-backed).
  useEffect(() => {
    let cancelled = false
    fetch('/api/admin/me', { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) {
          if (!cancelled) setIsAuthenticated(false)
          return
        }
        const json = (await res.json().catch(() => ({}))) as {
          email?: string
          fullName?: string
          username?: string | null
          role?: string
          mustChangePassword?: boolean
        }
        if (!cancelled) {
          setIsAuthenticated(true)
          setEmail(typeof json.email === 'string' ? json.email : '')
          setFullName(typeof json.fullName === 'string' ? json.fullName : '')
          setUsername(typeof json.username === 'string' ? json.username : null)
          setRole(json.role === 'superadmin' ? 'superadmin' : 'admin')
          setMustChangePassword(Boolean(json.mustChangePassword))
        }
      })
      .catch(() => {
        if (!cancelled) setIsAuthenticated(false)
      })
      .finally(() => {
        if (!cancelled) setCheckingSession(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError('')

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email, password }),
      })
      const json = (await res.json().catch(() => ({}))) as {
        error?: string
        email?: string
        fullName?: string
        username?: string | null
        role?: string
        mustChangePassword?: boolean
      }
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to login.')
      }
      setIsAuthenticated(true)
      setEmail(typeof json.email === 'string' ? json.email : email)
      setFullName(typeof json.fullName === 'string' ? json.fullName : '')
      setUsername(typeof json.username === 'string' ? json.username : null)
      setRole(json.role === 'superadmin' ? 'superadmin' : 'admin')
      setMustChangePassword(Boolean(json.mustChangePassword))
      setPassword('')
    } catch (error) {
      console.error('Login error:', error)
      setError(error instanceof Error ? error.message : 'Failed to login. Please check your credentials.')
    } finally {
      setLoading(false)
    }
  }

  const handleLogout = async () => {
    await fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
    setIsAuthenticated(false)
    setEmail('')
    setFullName('')
    setUsername(null)
    setPassword('')
    setRole('admin')
    setMustChangePassword(false)
    setShowPoster(false)
    setShowManageAdmins(false)
    setShowChangePassword(false)
  }

  if (checkingSession) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-navy via-hero to-navy flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-white/80" role="status" aria-label="Checking session" />
      </div>
    )
  }

  if (!isAuthenticated) {
    return (
      <div className="relative min-h-screen bg-gradient-to-br from-navy via-hero to-navy flex items-center justify-center p-4 overflow-hidden">
        <div className="absolute inset-0 bg-dot-grid opacity-40" aria-hidden="true" />
        <div className="relative bg-white rounded-3xl shadow-2xl shadow-navy/30 p-6 sm:p-8 max-w-md w-full border border-line animate-fade-up">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-ink transition-colors mb-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 rounded-md px-1 py-0.5"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Home
          </Link>
          <div className="text-center mb-6">
            <div className="mx-auto w-16 h-16 rounded-2xl bg-brand flex items-center justify-center mb-4 shadow-lg shadow-brand/30">
              <ShieldCheck className="w-8 h-8 text-white" />
            </div>
            <h1 className="text-2xl font-extrabold tracking-tight text-navy mb-1">CHO Admin Portal</h1>
            <p className="text-muted text-sm">City Health Office &middot; Bacolod City</p>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label htmlFor="admin-email" className="block text-[13px] font-semibold text-navy mb-1.5">Email or username</label>
              <input
                id="admin-email"
                type="text"
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-4 py-3 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20 text-base"
                placeholder="admin@cho.gov.ph or cho.admin"
              />
            </div>
            <div>
              <label htmlFor="admin-password" className="block text-[13px] font-semibold text-navy mb-1.5">Password</label>
              <input
                id="admin-password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20 text-base"
                placeholder="••••••••"
              />
            </div>

            {error && (
              <div className="p-3 bg-danger-surface border border-danger/30 rounded-xl" role="alert">
                <p className="text-sm text-danger">{error}</p>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full px-4 py-3.5 min-h-[48px] bg-brand text-white rounded-xl hover:bg-brand-dark transition-colors disabled:bg-disabled disabled:text-disabled-text disabled:cursor-not-allowed font-bold text-base shadow-md shadow-brand/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2"
            >
              {loading ? (
                <span className="inline-flex items-center gap-2">
                  <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" aria-hidden="true" />
                  Logging in…
                </span>
              ) : (
                'Login'
              )}
            </button>
          </form>

          <ul className="mt-6 grid grid-cols-3 gap-2 text-center">
            {[
              { icon: QrCode, label: 'QR check-in' },
              { icon: LayoutDashboard, label: 'Daily quotas' },
              { icon: ShieldCheck, label: 'Records' },
            ].map(f => (
              <li key={f.label} className="rounded-xl bg-page border border-line px-2 py-2.5">
                <f.icon className="w-4 h-4 mx-auto text-brand" />
                <p className="text-[11px] font-semibold text-muted mt-1">{f.label}</p>
              </li>
            ))}
          </ul>

          <p className="mt-4 text-center text-xs text-faint">
            Authorized CHO staff only
          </p>
          <p className="mt-1.5 text-center text-xs">
            <Link
              href="/privacy-policy"
              className="text-faint hover:text-muted underline-offset-2 hover:underline"
            >
              Privacy Policy
            </Link>
          </p>
        </div>
      </div>
    )
  }

  if (mustChangePassword) {
    return (
      <ChangePasswordModal
        email={email}
        forced
        onDone={() => setMustChangePassword(false)}
        onSignOut={handleLogout}
      />
    )
  }

  return (
    <div className="min-h-screen bg-page">
      <div className="bg-navy text-white px-4 sm:px-6 py-3 sticky top-0 z-10 shadow-md">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-brand flex items-center justify-center shadow-sm">
              <ShieldCheck className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-bold leading-tight">CHO Admin Portal</h1>
              <p className="text-[11px] text-white/60 leading-tight">
                {fullName || username || email} &middot; {role === 'superadmin' ? 'Superadmin' : 'Admin'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {role === 'superadmin' && (
              <button
                onClick={() => {
                  setShowManageAdmins((open) => !open)
                  setShowPoster(false)
                }}
                className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 bg-white/10 text-white text-sm font-medium rounded-xl hover:bg-white/20 transition-colors border border-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
              >
                {showManageAdmins ? <LayoutDashboard className="w-4 h-4" /> : <Users className="w-4 h-4" />}
                {showManageAdmins ? 'Dashboard' : 'Admins'}
              </button>
            )}
            <button
              onClick={() => {
                setShowPoster((poster) => !poster)
                setShowManageAdmins(false)
              }}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 bg-brand text-white text-sm font-semibold rounded-xl hover:bg-brand-dark transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              {showPoster ? <LayoutDashboard className="w-4 h-4" /> : <QrCode className="w-4 h-4" />}
              {showPoster ? 'Dashboard' : 'QR Poster'}
            </button>
            <button
              onClick={() => setShowChangePassword(true)}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 bg-white/10 text-white text-sm font-medium rounded-xl hover:bg-white/20 transition-colors border border-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              <KeyRound className="w-4 h-4" />
              Password
            </button>
            <button
              onClick={handleLogout}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 bg-white/10 text-white text-sm font-medium rounded-xl hover:bg-white/20 transition-colors border border-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              <LogOut className="w-4 h-4" />
              Logout
            </button>
          </div>
        </div>
      </div>

      {showManageAdmins && role === 'superadmin' ? (
        <AdminManagement currentEmail={email} onClose={() => setShowManageAdmins(false)} />
      ) : showPoster ? (
        <SiteQRPoster />
      ) : (
        <AdminDashboard />
      )}

      {showChangePassword && (
        <ChangePasswordModal
          email={email}
          onDone={() => setShowChangePassword(false)}
          onClose={() => setShowChangePassword(false)}
          onSignOut={handleLogout}
        />
      )}
    </div>
  )
}
