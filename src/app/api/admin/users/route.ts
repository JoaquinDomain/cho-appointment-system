import { NextResponse } from 'next/server'
import { requireSuperadmin } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { crossOriginRejection } from '@/lib/security/origin'
import {
  createAdminUser,
  isValidAdminEmail,
  isValidFullName,
  isValidUsername,
  listAdminAudit,
  listAdminUsers,
  normalizeEmail,
  normalizeFullName,
  normalizeUsername,
} from '@/lib/auth/admin-accounts'
import { MAX_PASSWORD_LENGTH, validateNewPassword } from '@/lib/auth/password-policy'

export const dynamic = 'force-dynamic'

function limited(req: Request, key: string, limit: number, windowMs: number): NextResponse | null {
  const rl = checkRateLimit(`${key}:${getClientIp(req)}`, limit, windowMs)
  return rl.allowed ? null : NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
}

export async function GET(req: Request) {
  const auth = await requireSuperadmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const limitedRes = limited(req, 'admin-users-list', 60, 60 * 1000)
  if (limitedRes) return limitedRes

  try {
    const [users, activity] = await Promise.all([listAdminUsers(), listAdminAudit(20)])
    return NextResponse.json(
      { users, activity, currentEmail: auth.email },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Error loading admin users:', error)
    return NextResponse.json({ error: 'Failed to load admin accounts.' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  const auth = await requireSuperadmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const originError = crossOriginRejection(req)
  if (originError) return originError
  const limitedRes = limited(req, 'admin-users-create', 30, 10 * 60 * 1000)
  if (limitedRes) return limitedRes

  let body: Record<string, unknown>
  try {
    const parsed: unknown = await req.json()
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  // The client may never choose a role. New accounts are always ADMIN.
  if (body.role !== undefined) {
    return NextResponse.json(
      { error: 'Role cannot be set here. New accounts are always created as admin.' },
      { status: 400 }
    )
  }

  const email = normalizeEmail(body.email)
  const fullName = normalizeFullName(body.full_name ?? body.fullName)
  const username = normalizeUsername(body.username)
  const password = body.password
  const confirmPassword = body.confirm_password ?? body.confirmPassword

  if (!isValidAdminEmail(email)) {
    return NextResponse.json({ error: 'A valid email address is required.' }, { status: 400 })
  }
  if (!isValidFullName(fullName)) {
    return NextResponse.json(
      { error: 'A full name is required (max 100 characters).' },
      { status: 400 }
    )
  }
  if (!isValidUsername(username)) {
    return NextResponse.json(
      {
        error:
          'Username must be 3-64 lowercase letters, digits, dots, underscores or dashes.',
      },
      { status: 400 }
    )
  }
  if (typeof password !== 'string') {
    return NextResponse.json({ error: 'A password is required.' }, { status: 400 })
  }
  if (typeof confirmPassword !== 'string') {
    return NextResponse.json({ error: 'Password confirmation is required.' }, { status: 400 })
  }
  if (password !== confirmPassword) {
    return NextResponse.json({ error: 'Passwords do not match.' }, { status: 400 })
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return NextResponse.json({ error: 'Password is too long.' }, { status: 400 })
  }
  const passwordError = validateNewPassword(password)
  if (passwordError) {
    return NextResponse.json({ error: passwordError }, { status: 400 })
  }

  const result = await createAdminUser(
    auth.email,
    { email, fullName, username, password },
    getClientIp(req)
  )
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  return NextResponse.json(
    { ok: true, user: result.user },
    { status: 201, headers: { 'Cache-Control': 'no-store' } }
  )
}
