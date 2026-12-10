import { NextResponse } from 'next/server'
import { destroySession, clearSessionCookieHeader } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { crossOriginRejection } from '@/lib/security/origin'

// logout, delete session and clear cookie
export async function POST(req: Request) {

  const originError = crossOriginRejection(req)
  if (originError) return originError
  const ip = getClientIp(req)
  const rl = checkRateLimit(`logout:${ip}`, 30, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }
  try {
    await destroySession(req)
  } catch (e) {
    // The cookie is cleared either way, but the row survived: do not report a
    // clean sign-out for a session that is still live server-side.
    console.error('Admin logout failed to delete the session row:', e)
    const res = NextResponse.json({ error: 'Failed to sign out. Try again.' }, { status: 503 })
    res.headers.set('Set-Cookie', clearSessionCookieHeader(req))
    return res
  }
  const res = NextResponse.json({ ok: true })
  res.headers.set('Set-Cookie', clearSessionCookieHeader(req))
  return res
}
