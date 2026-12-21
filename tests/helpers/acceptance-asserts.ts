// User-visible bubble assertions shared by acceptance tests.
// Order is always the send-call order; physical delivery timing is out of scope.

import assert from 'node:assert/strict'

export const FOOTER_RE = /^ctx (.+) · (running|idle) · (.+) tps · ttft (.+)$/u

/** footer 行的字段（正则捕获组；tps/ttft 保留展示文本，如 '10 tps' / '0.1s'）。 */
export interface BubbleFields {
  ctx: string
  status: string
  tps: string
  ttft: string
}

/** 一条气泡的解析结果：正文 + 可选 footer 行及其字段。 */
export interface ParsedBubble {
  body: string
  footer: string | null
  fields: BubbleFields | null
}

export function parseBubble(text: unknown): ParsedBubble {
  const value = String(text ?? '')
  const index = value.lastIndexOf('\n')
  if (index === -1) return { body: value, footer: null, fields: null }
  const last = value.slice(index + 1)
  const match = FOOTER_RE.exec(last)
  if (match === null) return { body: value, footer: null, fields: null }
  return {
    body: value.slice(0, index),
    footer: last,
    fields: {
      ctx: match[1],
      status: match[2],
      tps: match[3],
      ttft: match[4],
    },
  }
}

export function footerFields(text: unknown): BubbleFields {
  const parsed = parseBubble(text)
  assert.ok(parsed.fields !== null, `expected a footer line, got:\n${text}`)
  return parsed.fields
}

export function bodyOf(text: unknown): string {
  return parseBubble(text).body
}

/** assertFooter 的期望字段（只检查给出的字段；tps/ttft 可带单位）。 */
export interface FooterExpectation {
  status?: string
  ctx?: string
  tps?: string | number
  ttft?: string
}

export function assertFooter(text: unknown, expected: FooterExpectation = {}): BubbleFields {
  const fields = footerFields(text)
  if (expected.status !== undefined) assert.equal(fields.status, expected.status)
  if (expected.ctx !== undefined) assert.equal(fields.ctx, expected.ctx)
  if (expected.tps !== undefined) {
    assert.equal(fields.tps, String(expected.tps).replace(/\s*tps$/u, ''))
  }
  if (expected.ttft !== undefined) {
    assert.equal(fields.ttft, String(expected.ttft).replace(/^ttft\s+/u, ''))
  }
  return fields
}

export function assertNoFooter(text: unknown): void {
  assert.equal(parseBubble(text).footer, null, `expected no footer, got:\n${text}`)
}

export function assertSendTexts(actual: unknown, expected: unknown): void {
  assert.deepEqual(actual, expected)
}

/** Every expected substring appears in order (not necessarily contiguous). */
export function assertOrder(actualTexts: readonly string[], expectedSubstrings: readonly string[]): void {
  let cursor = 0
  for (const expected of expectedSubstrings) {
    const index = actualTexts.findIndex((text, i) => i >= cursor && String(text).includes(expected))
    assert.notEqual(index, -1, `missing ordered substring ${JSON.stringify(expected)} in:\n${actualTexts.join('\n---\n')}`)
    cursor = index + 1
  }
}

export function assertBubbleCount(harness: { texts(): readonly string[] }, count: number): void {
  assert.equal(harness.texts().length, count, `unexpected send count:\n${harness.texts().join('\n---\n')}`)
}

/** Assert one logical bubble contains the listed body fragments in order. */
export function assertBodyContains(text: unknown, fragments: readonly string[]): void {
  const body = bodyOf(text)
  let cursor = 0
  for (const fragment of fragments) {
    const index = body.indexOf(fragment, cursor)
    assert.notEqual(index, -1, `missing ${JSON.stringify(fragment)} in:\n${body}`)
    cursor = index + fragment.length
  }
}

export function isIdleMarker(text: unknown): boolean {
  const parsed = parseBubble(text)
  if (parsed.fields !== null) return parsed.fields.status === 'idle'
  return text === '[状态变更] idle'
}
