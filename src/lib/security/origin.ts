// Defense-in-depth CSRF check for state-changing requests.
//
// The session cookie is SameSite=Lax, so a cross-site form POST is already
// blocked by the browser. This adds an explicit same-origin check for clients
// that do send an Origin/Referer header.
//
// Policy:
//   * Origin present  -> its full origin (scheme + host + port) must match one
//                        of the request's own candidate origins.
//   * no Origin, Referer present -> the same comparison against the referer.
//   * neither header  -> allowed. Server-to-server callers, curl and the
//                        automated test suite send neither header, and a
//                        browser always sends Origin on a cross-site POST, so
//                        rejecting them would break real workflows without
//                        adding protection.
//
// Candidate origins come from the request itself and the configured public URL.
// `x-forwarded-host` is NOT trusted on its own: any client can send it, so
// honouring it would let the caller choose the value it is compared against.
// `x-forwarded-proto` is only combined with the Host header, which the reverse
// proxy sets from the real request.
function parseOrigin(value: string | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin.toLowerCase()
  } catch {
    return null
  }
}

function candidateOrigins(req: Request): string[] {
  const out: string[] = []

  try {
    out.push(new URL(req.url).origin.toLowerCase())
  } catch {
    /* a request without a parseable URL has no usable candidate */
  }

  const proto = (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase()
  const host = (req.headers.get('host') || '').split(',')[0].trim().toLowerCase()
  if (host && (proto === 'http' || proto === 'https')) out.push(`${proto}://${host}`)

  const appUrl = process.env.APP_URL
  if (appUrl) {
    const configured = parseOrigin(appUrl)
    if (configured) out.push(configured)
  }

  return [...new Set(out.filter(Boolean))]
}

function matchesAny(value: string | null, candidates: string[]): boolean {
  const origin = parseOrigin(value)
  if (!origin) return false
  return candidates.includes(origin)
}

export function isSameOriginRequest(req: Request): boolean {
  const origin = req.headers.get('origin')
  if (origin !== null) {
    // A present-but-malformed Origin is a rejection, never a pass.
    return matchesAny(origin, candidateOrigins(req))
  }

  const referer = req.headers.get('referer')
  if (referer !== null) {
    return matchesAny(referer, candidateOrigins(req))
  }

  return true
}

export function crossOriginRejection(req: Request): Response | null {
  if (isSameOriginRequest(req)) return null
  return Response.json({ error: 'Cross-origin request rejected.' }, { status: 403 })
}
