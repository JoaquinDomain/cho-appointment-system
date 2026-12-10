'use client'

import { useState } from 'react'
import { Check, Eye, EyeOff, KeyRound, LogOut, X } from 'lucide-react'
import { MIN_PASSWORD_LENGTH, validateNewPassword } from '@/lib/auth/password-policy'

interface ChangePasswordModalProps {
  email: string
  forced?: boolean
  onDone: () => void
  onClose?: () => void
  onSignOut?: () => void
}

export default function ChangePasswordModal({
  email,
  forced = false,
  onDone,
  onClose,
  onSignOut,
}: ChangePasswordModalProps) {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPasswords, setShowPasswords] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError('')

    const validation = validateNewPassword(newPassword)
    if (validation) {
      setError(validation)
      return
    }
    if (newPassword !== confirmPassword) {
      setError('The new passwords do not match.')
      return
    }
    if (newPassword === currentPassword) {
      setError('New password must be different from the current password.')
      return
    }

    setLoading(true)
    try {
      const res = await fetch('/api/admin/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      })
      const json = (await res.json().catch(() => ({}))) as {
        error?: string
        ok?: boolean
        reloginRequired?: boolean
      }
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to change the password.')
      }
      if (json.reloginRequired && onSignOut) {
        onSignOut()
        return
      }
      setSuccess(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change the password.')
    } finally {
      setLoading(false)
    }
  }

  const wrapperClass = forced
    ? 'relative min-h-screen bg-gradient-to-br from-navy via-hero to-navy flex items-center justify-center p-4 overflow-hidden'
    : 'fixed inset-0 z-50 bg-navy/60 backdrop-blur-sm flex items-center justify-center p-4'

  return (
    <div className={wrapperClass}>
      {forced && <div className="absolute inset-0 bg-dot-grid opacity-40" aria-hidden="true" />}
      <div
        className="relative bg-white rounded-3xl shadow-2xl shadow-navy/30 p-6 sm:p-8 max-w-md w-full border border-line animate-fade-up"
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-password-title"
      >
        {!forced && onClose && (
          <button
            type="button"
            onClick={onClose}
            className="absolute top-4 right-4 p-2 rounded-lg text-muted hover:text-ink hover:bg-page transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        )}

        <div className="text-center mb-6">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-brand flex items-center justify-center mb-4 shadow-lg shadow-brand/30">
            {success ? <Check className="w-7 h-7 text-white" /> : <KeyRound className="w-7 h-7 text-white" />}
          </div>
          <h2 id="change-password-title" className="text-xl font-extrabold tracking-tight text-navy">
            {success ? 'Password changed' : 'Change password'}
          </h2>
          <p className="text-muted text-sm mt-1 break-all">{email}</p>
        </div>

        {success ? (
          <div className="space-y-4">
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl">
              <p className="text-sm text-emerald-800">
                Your password has been updated. Other signed-in sessions were signed out.
              </p>
            </div>
            <button
              type="button"
              onClick={onDone}
              className="w-full px-4 py-3.5 min-h-[48px] bg-brand text-white rounded-xl hover:bg-brand-dark transition-colors font-bold text-base shadow-md shadow-brand/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2"
            >
              {forced ? 'Continue to dashboard' : 'Done'}
            </button>
          </div>
        ) : (
          <>
            {forced && (
              <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-xl">
                <p className="text-sm text-amber-900">
                  Your temporary password must be changed before you can use the admin dashboard.
                </p>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="current-password" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Current password
                </label>
                <input
                  id="current-password"
                  type={showPasswords ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full px-4 py-3 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20 text-base"
                  placeholder="Enter your current password"
                />
              </div>
              <div>
                <label htmlFor="new-password" className="block text-[13px] font-semibold text-navy mb-1.5">
                  New password
                </label>
                <input
                  id="new-password"
                  type={showPasswords ? 'text' : 'password'}
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full px-4 py-3 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20 text-base"
                  placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                />
              </div>
              <div>
                <label htmlFor="confirm-password" className="block text-[13px] font-semibold text-navy mb-1.5">
                  Confirm new password
                </label>
                <input
                  id="confirm-password"
                  type={showPasswords ? 'text' : 'password'}
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full px-4 py-3 border border-line rounded-xl text-ink placeholder:text-faint bg-white outline-none transition-all focus:border-brand focus:ring-2 focus:ring-brand/20 text-base"
                  placeholder="Re-enter the new password"
                />
              </div>

              <label className="inline-flex items-center gap-2 text-sm text-muted cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showPasswords}
                  onChange={(e) => setShowPasswords(e.target.checked)}
                  className="rounded border-line text-brand focus:ring-brand/30"
                />
                {showPasswords ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                Show passwords
              </label>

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
                    Updating…
                  </span>
                ) : (
                  'Update password'
                )}
              </button>
            </form>

            {forced && onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                className="mt-3 w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-sm font-medium text-muted hover:text-ink transition-colors rounded-xl hover:bg-page focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
              >
                <LogOut className="w-4 h-4" />
                Sign out
              </button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
