import { gunzipSync } from 'node:zlib'

const packedKey = 'WESHIRT_RUNTIME_CONFIG_GZIP'
const maxEncodedBytes = 8192
const maxDecodedBytes = 32768
const name = /^[A-Z][A-Z0-9_]{0,95}$/

export function cloudBaseRuntimeEnv(platform) {
  if (!Object.hasOwn(platform, packedKey)) return platform
  const { [packedKey]: encoded, ...env } = platform
  try {
    if (typeof encoded !== 'string' || encoded.length > maxEncodedBytes || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error()
    const bytes = Buffer.from(encoded, 'base64url')
    if (bytes.toString('base64url') !== encoded) throw new Error()
    const raw = gunzipSync(bytes, { maxOutputLength: maxDecodedBytes })
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
    const entries = Object.entries(data)
    if (!entries.length || entries.length > 128) throw new Error()
    for (const [key, value] of entries) {
      if (key === packedKey || !name.test(key) || typeof value !== 'string' || value.includes('\0') ||
        (Object.hasOwn(platform, key) && env[key] !== value)) throw new Error()
      env[key] = value
    }
    return env
  } catch {
    throw new Error('WESHIRT_RUNTIME_CONFIG_GZIP is invalid or conflicts with runtime environment')
  }
}
