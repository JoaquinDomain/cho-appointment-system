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
    ? 'lab-ui relative min-h-screen bg-page flex items-center justify-center p-4 overflow-hidden'
    : 'fixed inset-0 z-50 bg-navy/40 flex items-center justify-center p-4 overflow-y-auto'

  return (
    <div className={wrapperClass}>
      {forced && <div className="absolute inset-0 opacity-40" aria-hidden="true" />}
      <div
        className="panel relative w-full max-w-md max-h-[90vh] overflow-y-auto slim-scroll p-6 sm:p-8 animate-fade-up"
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-password-title"
      >
        {!forced && onClose && (
          <button
            type="button"
            onClick={onClose}
            className="btn btn-ghost p-2 absolute top-4 right-4 z-20"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        <div className="sticky top-0 z-10 bg-white border-b border-line text-center mb-6 pb-4">
          <div className="mx-auto w-16 h-16 rounded-2xl bg-gradient-to-br from-[#2f8ff0] to-brand flex items-center justify-center mb-4 text-white shadow-[0_10px_22px_rgba(10,99,195,0.28)]">
            {success ? <Check className="w-7 h-7 text-white" /> : <KeyRound className="w-7 h-7 text-white" />}
          </div>
          <h2 id="change-password-title" className="text-xl font-semibold tracking-tight text-navy">
            {success ? 'Password changed' : 'Change password'}
          </h2>
          <p className="text-muted text-sm mt-1 break-all">{email}</p>
        </div>

        {success ? (
          <div className="space-y-4">
            <div className="p-3 bg-ok-surface border border-ok/30 rounded-xl">
              <p className="text-sm text-ok">
                Your password has been updated. Other signed-in sessions were signed out.
              </p>
            </div>
            <button
              type="button"
              onClick={onDone}
              className="btn btn-primary btn-lg w-full"
            >
              {forced ? 'Continue to dashboard' : 'Done'}
            </button>
          </div>
        ) : (
          <>
            {forced && (
              <div className="mb-4 p-3 bg-warn-surface border border-warn/30 rounded-xl">
                <p className="text-sm text-warn">
                  Your temporary password must be changed before you can use the admin dashboard.
                </p>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="current-password" className="label">
                  Current password
                </label>
                <input
                  id="current-password"
                  type={showPasswords ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="field"
                  placeholder="Enter your current password"
                />
              </div>
              <div>
                <label htmlFor="new-password" className="label">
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
                  className="field"
                  placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                />
              </div>
              <div>
                <label htmlFor="confirm-password" className="label">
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
                  className="field"
                  placeholder="Re-enter the new password"
                />
              </div>

              <label className="inline-flex items-center gap-2 text-sm text-muted cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showPasswords}
                  onChange={(e) => setShowPasswords(e.target.checked)}
                  className="w-4 h-4 accent-brand"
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
                className="btn btn-primary btn-lg w-full"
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
                className="btn btn-ghost w-full mt-3"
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
