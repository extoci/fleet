/** Pages only change on deploy, which starts a new edge cache; the hour keeps GitHub stars fresh. */
const PAGE_POLICY = 'max-age=3600, stale-while-revalidate=86400'

/**
 * Edge cache policy for a rendered page, or undefined when it must not be shared.
 * The edge keys on the URL and ignores cookies, while Holocron renders config previews and dismissed
 * banners from its own cookies and query. Only inputs known not to reach the markup are allowed, so
 * one visitor's render never becomes everyone's.
 */
export function edgeCacheControl(request: Request, response: Response): string | undefined {
  if (request.method !== 'GET' && request.method !== 'HEAD') return
  if (response.status !== 200 || response.headers.has('set-cookie')) return
  // Only replace the framework's default, never a route's own policy.
  if (response.headers.get('cache-control') !== 'no-store') return
  if (!/^text\/(html|x-component)\b/.test(response.headers.get('content-type') ?? '')) return
  // `__rsc` marks a client navigation; the browser alone reads the theme cookie.
  for (const name of new URL(request.url).searchParams.keys()) if (name !== '__rsc') return
  const cookies = request.headers.get('cookie')?.split(';') ?? []
  if (cookies.some((cookie) => cookie.trim() && !/^\s*color-theme=/.test(cookie))) return
  return PAGE_POLICY
}
