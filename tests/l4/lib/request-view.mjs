// Request inspection helpers for L4 black-box tests.
//
// Pure functions over a manual-model request: what the harness actually fed
// the model. They answer the common questions without requiring the tester to
// know the DSH message shapes; `request.messages` stays available as the raw
// escape hatch.

function blockTexts(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
}

/** All user-message texts, in message order (multi-block messages join with \n). */
export function userTexts(request) {
  return (request?.messages ?? [])
    .filter(message => message?.role === 'user')
    .map(message => blockTexts(message).join('\n'))
    .filter(value => value !== '')
}

/** The last user-message text (what usually triggered this request). */
export function lastUserText(request) {
  const texts = userTexts(request)
  return texts.length === 0 ? undefined : texts[texts.length - 1]
}

/** All tool-result texts, in message order. */
export function toolResultTexts(request) {
  return (request?.messages ?? [])
    .filter(message => message?.role === 'tool')
    .map(message => blockTexts(message).join('\n'))
    .filter(value => value !== '')
}

/**
 * Does the request carry a tool result? With `{ id }` it must match the
 * toolCallId; with `{ text }` (or a plain string) some result must contain it.
 */
export function hasToolResult(request, criteria = {}) {
  const wantId = typeof criteria === 'string' ? undefined : criteria?.id
  const wantText = typeof criteria === 'string' ? criteria : criteria?.text
  return (request?.messages ?? []).some(message => {
    if (message?.role !== 'tool') return false
    if (wantId !== undefined && message.toolCallId !== wantId) return false
    if (wantText !== undefined && !blockTexts(message).some(text => text.includes(wantText))) return false
    return true
  })
}

/** Deep text search over the whole request payload (the old stringify trick, named). */
export function includesText(request, needle) {
  return JSON.stringify(request?.messages ?? []).includes(needle)
}
