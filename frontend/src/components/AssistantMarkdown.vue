<template>
  <div class="assistant-markdown" v-html="safeHtml" />
</template>

<script setup>
import { computed } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

const props = defineProps({ text: { type: String, required: true } })
const tags = [
  'p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'b', 'i', 'del',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
]
const safeHtml = computed(() => DOMPurify.sanitize(marked.parse(props.text, { gfm: true, breaks: true }), {
  ALLOWED_TAGS: tags,
  ALLOWED_ATTR: ['href', 'title', 'start'],
  ALLOW_ARIA_ATTR: false,
  ALLOW_DATA_ATTR: false,
}))
</script>

<style scoped>
.assistant-markdown { min-width: 0; font-size: 15px; line-height: 1.8; overflow-wrap: anywhere; }
.assistant-markdown :deep(p), .assistant-markdown :deep(ul), .assistant-markdown :deep(ol) { margin-block: .62em; }
.assistant-markdown :deep(ul), .assistant-markdown :deep(ol) { padding-inline-start: 1.4em; }
.assistant-markdown :deep(ul) { list-style: disc; }
.assistant-markdown :deep(ol) { list-style: decimal; }
.assistant-markdown :deep(h1), .assistant-markdown :deep(h2), .assistant-markdown :deep(h3),
.assistant-markdown :deep(h4), .assistant-markdown :deep(h5), .assistant-markdown :deep(h6) {
  margin: 1em 0 .45em;
  color: var(--text);
  font-weight: 700;
  line-height: 1.35;
}
.assistant-markdown :deep(h1) { font-size: 1.5em; }
.assistant-markdown :deep(h2) { font-size: 1.3em; }
.assistant-markdown :deep(h3) { font-size: 1.16em; }
.assistant-markdown :deep(h4), .assistant-markdown :deep(h5), .assistant-markdown :deep(h6) { font-size: 1.04em; }
.assistant-markdown :deep(strong) { color: var(--text); font-weight: 750; }
.assistant-markdown :deep(a) { color: var(--primary); text-decoration: underline; text-underline-offset: .16em; }
.assistant-markdown :deep(blockquote) {
  margin: .8em 0;
  padding: .25em 0 .25em .8em;
  border-inline-start: 3px solid var(--primary);
  color: var(--text-dim);
}
.assistant-markdown :deep(code) { padding: .15em .3em; border-radius: 5px; background: var(--bg); font-size: .9em; }
.assistant-markdown :deep(pre), .assistant-markdown :deep(table) { max-width: 100%; overflow: auto; }
.assistant-markdown :deep(pre) { padding: 10px 12px; background: var(--bg); border-radius: 8px; }
.assistant-markdown :deep(pre code) { padding: 0; }
.assistant-markdown :deep(table) { display: block; width: max-content; border-collapse: collapse; font-size: .9em; }
.assistant-markdown :deep(th), .assistant-markdown :deep(td) { padding: .35em .65em; border: 1px solid var(--border); }
.assistant-markdown :deep(th) { text-align: start; }
.assistant-markdown :deep(hr) { border: 0; border-top: 1px solid var(--border); }
.assistant-markdown > :deep(:first-child) { margin-top: 0; }
.assistant-markdown > :deep(:last-child) { margin-bottom: 0; }
</style>
