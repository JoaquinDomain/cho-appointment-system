// Defense-in-depth CSRF check for state-changing requests.
// The session cookie is SameSite=Lax, so a cross-site form POST is already
// blocked by the browser. This adds an explicit same-origin check for clients
// that do send an Origin/Referer header. Requests without either header
// (server-to-server, curl, the automated test suite) are allowed.
function hostOf(value: string | null): string {
  if (!value) return ''
  try {
    return new URL(value).host.toLowerCase()
  } catch {
    return ''
  }
}

function expectedHost(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-host')
  if (forwarded) return forwarded.split(',')[0].trim().toLowerCase()
  return (req.headers.get('host') || '').toLowerCase()
}

export function isSameOriginRequest(req: Request): boolean {
  const origin = req.headers.get('origin')
  if (origin) {
    const expected = expectedHost(req)
    return Boolean(expected) && hostOf(origin) === expected
  }

  const referer = req.headers.get('referer')
  if (referer) {
    const expected = expectedHost(req)
    return Boolean(expected) && hostOf(referer) === expected
  }

  return true
}

export function crossOriginRejection(req: Request): Response | null {
  if (isSameOriginRequest(req)) return null
  return Response.json({ error: 'Cross-origin request rejected.' }, { status: 403 })
}
