import { NextResponse } from 'next/server'
import { verifyPassword, verifyAgainstDummy } from '@/lib/auth/password'
import { MAX_PASSWORD_LENGTH } from '@/lib/auth/password-policy'
import {
  findAdminForLogin,
  isActiveValue,
  isValidAdminEmail,
  isValidUsername,
  normalizeRole,
  recordAdminLogin,
  requiresPasswordChange,
  type AdminLoginRow,
} from '@/lib/auth/admin-accounts'
import { createSession, sessionCookieHeader } from '@/lib/auth/session'
import {
  checkRateLimit,
  peekRateLimit,
  recordRateLimit,
  getClientIp,
  limitFromEnv,
} from '@/lib/security/rate-limit'
import { crossOriginRejection } from '@/lib/security/origin'

// defaults; overridable via RL_LOGIN_FAIL_LIMIT / RL_LOGIN_FAIL_WINDOW_MS
const ACCOUNT_FAIL_LIMIT = 5
const ACCOUNT_FAIL_WINDOW_MS = 15 * 60 * 1000 // 15 minutes

const invalidCredentials = () =>
  NextResponse.json({ error: 'Invalid email, username or password.' }, { status: 401 })

// POST login, sets session cookie on success.
// The identifier may be an email (existing accounts) or a username.
// Same error message either way so accounts cannot be guessed.
// Two rate limits: per-IP (every attempt) and per-account (failures only,
// so a distributed attacker still cannot brute-force one account).
export async function POST(req: Request) {

  const originError = crossOriginRejection(req)
  if (originError) return originError
  const ip = getClientIp(req)
  const ipLimit = limitFromEnv('RL_LOGIN_IP', 10, 10 * 60 * 1000)
  const rl = checkRateLimit(`login:${ip}`, ipLimit.limit, ipLimit.windowMs)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many login attempts. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
    )
  }

  let body: { email?: unknown; username?: unknown; identifier?: unknown; password?: unknown }
  try {
    body = await req.json()
  } catch {
    return invalidCredentials()
  }

  const rawIdentifier =
    typeof body.identifier === 'string'
      ? body.identifier
      : typeof body.email === 'string'
        ? body.email
        : typeof body.username === 'string'
          ? body.username
          : ''
  const identifier = rawIdentifier.trim().toLowerCase()
  const password = typeof body.password === 'string' ? body.password : ''
  const identifierValid = identifier.includes('@')
    ? isValidAdminEmail(identifier)
    : isValidUsername(identifier)

  if (
    !identifier ||
    identifier.length > 254 ||
    !identifierValid ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    return invalidCredentials()
  }

  const failKey = `login-fail:${identifier}`
  const accountLimitCfg = limitFromEnv(
    'RL_LOGIN_FAIL',
    ACCOUNT_FAIL_LIMIT,
    ACCOUNT_FAIL_WINDOW_MS
  )
  const accountLimit = peekRateLimit(failKey, accountLimitCfg.limit, accountLimitCfg.windowMs)
  if (!accountLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many login attempts. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(accountLimit.retryAfterSec) } }
    )
  }

  let row: AdminLoginRow | null = null
  try {
    row = await findAdminForLogin(identifier)
  } catch (e) {
    console.error('Login lookup failed:', e)
    return NextResponse.json({ error: 'Login service unavailable.' }, { status: 503 })
  }

  if (!row) {
    verifyAgainstDummy(password)
    recordRateLimit(failKey, accountLimitCfg.windowMs)
    return invalidCredentials()
  }
  if (!verifyPassword(password, row.password_hash)) {
    recordRateLimit(failKey, accountLimitCfg.windowMs)
    return invalidCredentials()
  }
  if (!isActiveValue(row.is_active)) {
    recordRateLimit(failKey, accountLimitCfg.windowMs)
    return invalidCredentials()
  }

  let token: string
  try {
    token = await createSession(row.email)
  } catch (e) {
    console.error('Session creation failed:', e)
    return NextResponse.json({ error: 'Login service unavailable.' }, { status: 503 })
  }

  await recordAdminLogin(row.email).catch((e) => {
    console.error('Last login update failed:', e)
  })

  const res = NextResponse.json({
    ok: true,
    email: row.email,
    fullName: row.full_name || '',
    username: row.username || null,
    role: normalizeRole(row.role),
    mustChangePassword: requiresPasswordChange(row.must_change_password),
  })
  res.headers.set('Set-Cookie', sessionCookieHeader(token, req))
  return res
}
