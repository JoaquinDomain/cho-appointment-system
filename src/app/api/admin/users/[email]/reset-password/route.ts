import { NextResponse } from 'next/server'
import { requireSuperadmin } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { crossOriginRejection } from '@/lib/security/origin'
import {
  isValidAdminEmail,
  normalizeEmail,
  resetAdminPassword,
} from '@/lib/auth/admin-accounts'

export const dynamic = 'force-dynamic'

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ email: string }> }
) {
  const auth = await requireSuperadmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const originError = crossOriginRejection(req)
  if (originError) return originError
  const rl = checkRateLimit(
    `admin-users-reset:${getClientIp(req)}`,
    20,
    10 * 60 * 1000
  )
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  const { email: rawEmail } = await params
  const targetEmail = normalizeEmail(decodeParam(rawEmail))
  if (!isValidAdminEmail(targetEmail)) {
    return NextResponse.json({ error: 'A valid email address is required.' }, { status: 400 })
  }
  if (targetEmail === auth.email) {
    return NextResponse.json(
      { error: 'Use the Change Password form for your own account.' },
      { status: 400 }
    )
  }

  const result = await resetAdminPassword(auth.email, targetEmail, getClientIp(req))
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  return NextResponse.json(
    {
      ok: true,
      user: result.user,
      temporaryPassword: result.temporaryPassword,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
