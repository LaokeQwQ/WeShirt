import { marked } from 'marked'
import DOMPurify from 'dompurify'

const ASSISTANT_TAGS = [
  'p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'b', 'i', 'del',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
]

export const SAFE_LINK_PATTERN = /^(?:https?:\/\/|mailto:|\/(?!\/)|#|\.\.?\/)/i

let hookInstalled = false

export function sanitizeLinkElement(node) {
  if (!node || String(node.tagName || '').toUpperCase() !== 'A') return
  const href = String(node.getAttribute('href') || '').trim()
  if (!href || !SAFE_LINK_PATTERN.test(href)) {
    node.removeAttribute('href')
    node.removeAttribute('target')
    node.removeAttribute('rel')
    return
  }
  if (/^https?:\/\//i.test(href)) {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer')
  } else {
    node.removeAttribute('target')
    node.removeAttribute('rel')
  }
}

function ensureLinkHook() {
  if (hookInstalled || typeof DOMPurify.addHook !== 'function') return
  hookInstalled = true
  DOMPurify.addHook('afterSanitizeAttributes', sanitizeLinkElement)
}

export function renderAssistantMarkdown(text) {
  ensureLinkHook()
  return DOMPurify.sanitize(marked.parse(String(text || ''), { gfm: true, breaks: true }), {
    ALLOWED_TAGS: ASSISTANT_TAGS,
    ALLOWED_ATTR: ['href', 'title', 'start'],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  })
}

export function renderAnnouncementMarkdown(value) {
  ensureLinkHook()
  return DOMPurify.sanitize(marked.parse(String(value || '').slice(0, 20000), { gfm: true, breaks: true }), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'iframe', 'form', 'input', 'button'],
    FORBID_ATTR: ['style', 'target', 'rel'],
  })
}
