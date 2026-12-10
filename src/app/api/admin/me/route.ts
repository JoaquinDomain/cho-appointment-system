import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'

export const dynamic = 'force-dynamic'

// check who is logged in
export async function GET(req: Request) {
  const ip = getClientIp(req)
  const rl = checkRateLimit(`admin-me:${ip}`, 60, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  const auth = await requireAdmin(req, { allowPasswordChangeRequired: true })
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  return NextResponse.json({
    email: auth.email,
    fullName: auth.fullName,
    username: auth.username,
    role: auth.role,
    mustChangePassword: auth.mustChangePassword,
  })
}
