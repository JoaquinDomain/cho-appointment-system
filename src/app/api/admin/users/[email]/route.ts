import { NextResponse } from 'next/server'
import { requireSuperadmin } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { crossOriginRejection } from '@/lib/security/origin'
import {
  isValidAdminEmail,
  isValidFullName,
  isValidUsername,
  normalizeEmail,
  normalizeFullName,
  normalizeUsername,
  updateAdminUser,
} from '@/lib/auth/admin-accounts'

export const dynamic = 'force-dynamic'

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function parseActive(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  if (value === 1 || value === 0) return value === 1
  return undefined
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ email: string }> }
) {
  const auth = await requireSuperadmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const originError = crossOriginRejection(req)
  if (originError) return originError
  const rl = checkRateLimit(`admin-users-update:${getClientIp(req)}`, 60, 10 * 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  const { email: rawEmail } = await params
  const targetEmail = normalizeEmail(decodeParam(rawEmail))
  if (!isValidAdminEmail(targetEmail)) {
    return NextResponse.json({ error: 'A valid email address is required.' }, { status: 400 })
  }

  let body: Record<string, unknown>
  try {
    const parsed: unknown = await req.json()
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  // Roles are never editable through ordinary account management. This blocks
  // privilege escalation even if a regular admin tampers with the request.
  if (body.role !== undefined) {
    return NextResponse.json(
      { error: 'Role cannot be changed through account management.' },
      { status: 400 }
    )
  }

  const rawFullName = body.full_name ?? body.fullName
  const rawUsername = body.username
  const rawActive = body.is_active ?? body.isActive

  if (rawFullName === undefined && rawUsername === undefined && rawActive === undefined) {
    return NextResponse.json(
      { error: 'Provide full_name, username and/or is_active.' },
      { status: 400 }
    )
  }
  if (rawFullName !== undefined && !isValidFullName(rawFullName)) {
    return NextResponse.json(
      { error: 'A full name is required (max 100 characters).' },
      { status: 400 }
    )
  }
  if (rawUsername !== undefined && !isValidUsername(rawUsername)) {
    return NextResponse.json(
      {
        error:
          'Username must be 3-64 lowercase letters, digits, dots, underscores or dashes.',
      },
      { status: 400 }
    )
  }
  if (rawActive !== undefined && parseActive(rawActive) === undefined) {
    return NextResponse.json({ error: 'is_active must be a boolean.' }, { status: 400 })
  }

  const result = await updateAdminUser(
    auth.email,
    targetEmail,
    {
      fullName: rawFullName === undefined ? undefined : normalizeFullName(rawFullName),
      username: rawUsername === undefined ? undefined : normalizeUsername(rawUsername),
      isActive: parseActive(rawActive),
    },
    getClientIp(req)
  )
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  return NextResponse.json(
    { ok: true, user: result.user },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
