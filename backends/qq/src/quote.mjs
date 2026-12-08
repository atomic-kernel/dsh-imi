// QQ inbound quote assembly.
//
// A quoted message is available as a snapshot in msgElements[0].content when
// refMsgIdx is set. Quoted `@` tokens are never stripped (only the live body
// is). Missing/non-text quotes are omitted, leaving just the body.

const QUOTE_MAX_CHARS = 2000

function quotedLine(line) {
  return `> ${line}`
}

/**
 * Build a quote block whose every line starts with "> " and which ends with a
 * newline before the body. Returns '' when no usable quote exists.
 */
export function buildQuote(msg) {
  if (!msg?.refMsgIdx) return ''
  const elements = Array.isArray(msg.msgElements) ? msg.msgElements : []
  const content = elements[0]?.content
  if (typeof content !== 'string' || content.trim() === '') return ''

  const lines = content.split(/\r\n|\r|\n/)
  const out = []
  let length = 0
  for (const line of lines) {
    const rendered = quotedLine(line)
    const nextLength = length + rendered.length + 1
    if (nextLength > QUOTE_MAX_CHARS) {
      const remaining = QUOTE_MAX_CHARS - length - 4 // "> " + "…" + newline
      if (remaining > 0) {
        let cut = Math.min(remaining, line.length)
        if (isHighSurrogate(line.charCodeAt(cut - 1)) && isLowSurrogate(line.charCodeAt(cut))) {
          cut -= 1
        }
        out.push(`> ${line.slice(0, cut)}…`)
      } else if (out.length === 0) {
        out.push('> …')
      }
      break
    }
    out.push(rendered)
    length = nextLength
  }
  return `${out.join('\n')}\n`
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Quote block (optional) followed directly by the body. */
export function assembleInbound(body, msg) {
  return `${buildQuote(msg)}${body}`
}
