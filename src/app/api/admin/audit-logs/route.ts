import { NextResponse } from 'next/server'
import { requireSuperadmin } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { countAdminAudit, listAdminAudit } from '@/lib/auth/admin-accounts'

export const dynamic = 'force-dynamic'

function intParam(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) return fallback
  return Math.min(Math.max(parsed, min), max)
}

export async function GET(req: Request) {
  const auth = await requireSuperadmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const rl = checkRateLimit(`admin-audit-logs:${getClientIp(req)}`, 60, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  const url = new URL(req.url)
  const limit = intParam(url.searchParams.get('limit'), 50, 1, 100)
  const offset = intParam(url.searchParams.get('offset'), 0, 0, 1000000)

  try {
    const [entries, total] = await Promise.all([
      listAdminAudit(limit, offset),
      countAdminAudit(),
    ])
    return NextResponse.json(
      { entries, total, limit, offset },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Error loading admin audit logs:', error)
    return NextResponse.json({ error: 'Failed to load audit logs.' }, { status: 500 })
  }
}
