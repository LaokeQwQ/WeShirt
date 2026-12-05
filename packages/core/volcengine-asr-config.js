export const DEFAULT_VOLCENGINE_ASR_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async'
export const DEFAULT_VOLCENGINE_ASR_RESOURCE_ID = 'volc.seedasr.sauc.duration'

export function volcengineAsrConfig(env = globalThis.process?.env ?? {}) {
  const apiKey = typeof env?.VOLCENGINE_ASR_API_KEY === 'string' ? env.VOLCENGINE_ASR_API_KEY.trim() : ''
  const resourceId = typeof env?.VOLCENGINE_ASR_RESOURCE_ID === 'string' && env.VOLCENGINE_ASR_RESOURCE_ID.trim()
    ? env.VOLCENGINE_ASR_RESOURCE_ID.trim()
    : DEFAULT_VOLCENGINE_ASR_RESOURCE_ID
  const rawUrl = typeof env?.VOLCENGINE_ASR_URL === 'string' && env.VOLCENGINE_ASR_URL.trim()
    ? env.VOLCENGINE_ASR_URL.trim()
    : DEFAULT_VOLCENGINE_ASR_URL
  let validUrl = false
  try {
    const parsed = new URL(rawUrl)
    validUrl = parsed.protocol === 'wss:' || parsed.protocol === 'ws:'
  } catch {
    validUrl = false
  }
  return {
    configured: Boolean(apiKey) && validUrl,
    apiKey,
    resourceId,
    url: validUrl ? rawUrl : DEFAULT_VOLCENGINE_ASR_URL,
  }
}
