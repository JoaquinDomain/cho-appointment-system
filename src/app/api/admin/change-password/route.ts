import { NextResponse } from 'next/server'
import { changeOwnPassword } from '@/lib/auth/admin-accounts'
import { MAX_PASSWORD_LENGTH, validateNewPassword } from '@/lib/auth/password-policy'
import {
  clearSessionCookieHeader,
  createSession,
  requireAdmin,
  sessionCookieHeader,
} from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { crossOriginRejection } from '@/lib/security/origin'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  const auth = await requireAdmin(req, { allowPasswordChangeRequired: true })
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const originError = crossOriginRejection(req)
  if (originError) return originError

  const rl = checkRateLimit(`admin-change-password:${getClientIp(req)}`, 10, 10 * 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  let body: Record<string, unknown>
  try {
    const parsed: unknown = await req.json()
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const currentPassword =
    body.current_password ?? body.currentPassword
  const newPassword = body.new_password ?? body.newPassword
  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    return NextResponse.json({ error: 'Current password is required.' }, { status: 400 })
  }
  if (currentPassword.length > MAX_PASSWORD_LENGTH) {
    return NextResponse.json({ error: 'Current password is too long.' }, { status: 400 })
  }
  if (typeof newPassword !== 'string') {
    return NextResponse.json({ error: 'New password is required.' }, { status: 400 })
  }
  const validation = validateNewPassword(newPassword)
  if (validation) {
    return NextResponse.json({ error: validation }, { status: 400 })
  }

  const result = await changeOwnPassword(
    auth.email,
    currentPassword,
    newPassword,
    getClientIp(req)
  )
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  let token: string | null = null
  try {
    token = await createSession(auth.email)
  } catch (error) {
    console.error('Session refresh after password change failed:', error)
  }

  const res = NextResponse.json(
    { ok: true, reloginRequired: !token },
    { headers: { 'Cache-Control': 'no-store' } }
  )
  res.headers.set(
    'Set-Cookie',
    token ? sessionCookieHeader(token, req) : clearSessionCookieHeader(req)
  )
  return res
}
