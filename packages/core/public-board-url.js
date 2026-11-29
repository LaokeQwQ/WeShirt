export function publicBoardReadUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        /^(?:[a-z0-9-]+\.[a-z0-9-]+\.app|[a-z0-9-]+\.service)\.tcloudbase\.com$/.test(url.hostname) &&
        /^\/[a-zA-Z0-9_-]{1,80}$/.test(url.pathname) && !/[?#]/.test(url.href)) return url.href
  } catch { /* Invalid service configuration leaves the existing API available. */ }
  return ''
}
