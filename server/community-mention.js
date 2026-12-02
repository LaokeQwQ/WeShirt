import { b64url, unb64url } from '../packages/core/auth.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const purpose = encoder.encode('weshirt/community-mention/v1')
const prefix = 'mention2_'
const nonceBytes = 12
const newReference = /^mention2_[A-Za-z0-9_-]{39,171}$/
export const isLegacyMention = value => /^mention_[a-f0-9-]{36}$/.test(value)
export const isMentionReference = value => typeof value === 'string' && (isLegacyMention(value) || newReference.test(value))
const isUserId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value)

export function createCommunityMentions(secret) {
  const material = String(secret || '').trim()
  const refs = new Map()
  let keyPromise
  const key = () => keyPromise ??= crypto.subtle.importKey('raw', encoder.encode(material), 'HKDF', false, ['deriveKey']).then(source =>
    crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: purpose },
      source, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))

  return {
    reference(uid, channel) {
      if (material.length < 16 || !isUserId(uid)) return null
      const id = channel + '|' + uid
      if (refs.has(id)) return refs.get(id)
      const iv = crypto.getRandomValues(new Uint8Array(nonceBytes))
      const result = key().then(async secretKey => {
        const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: encoder.encode(channel) }, secretKey, encoder.encode(uid)))
        const output = new Uint8Array(iv.length + ciphertext.length)
        output.set(iv)
        output.set(ciphertext, iv.length)
        return prefix + b64url(output)
      }).catch(error => {
        if (refs.get(id) === result) refs.delete(id)
        throw error
      })
      // A cached reference keeps repeated messages from the same author
      // selectable as one target. Another worker can decrypt it with the same key.
      if (refs.size >= 2048) refs.delete(refs.keys().next().value)
      refs.set(id, result)
      return result
    },
    async resolve(ref, channel) {
      if (material.length < 16 || !newReference.test(ref)) return null
      try {
        const raw = unb64url(ref.slice(prefix.length))
        if (prefix + b64url(raw) !== ref) return null
        const uid = decoder.decode(await crypto.subtle.decrypt({
          name: 'AES-GCM', iv: raw.subarray(0, nonceBytes), additionalData: encoder.encode(channel),
        }, await key(), raw.subarray(nonceBytes)))
        return isUserId(uid) ? uid : null
      } catch {
        return null
      }
    },
  }
}
