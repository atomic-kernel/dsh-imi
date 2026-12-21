// Bubble recorder for L4 black-box tests.
//
// The harness records every `imi_backend_send` logical message here, in send
// order, with an arrival timestamp. Tests get one object with the observation
// helpers they previously hand-rolled per file (arrays + waitFor copies).

import { waitFor } from './wait.js'
import type { TextPredicate } from './predicates.js'

/** A bubble matcher: a predicate, or a string meaning "includes". */
export type BubbleSpec = string | TextPredicate

export interface BubbleEntry {
  text: string
  at: number
}

export interface BubbleWaitOptions {
  timeoutMs?: number
  intervalMs?: number
}

export interface BubbleLog {
  /** Record one bubble. Harness-internal; send order = record order. */
  record(text: string): void

  /** Snapshot of [{ text, at }] in order. */
  readonly entries: readonly BubbleEntry[]

  /** Snapshot of bubble texts in order. */
  readonly texts: string[]

  readonly count: number

  last(): string | undefined

  filter(spec: BubbleSpec): string[]

  find(spec: BubbleSpec): string | undefined

  has(spec: BubbleSpec): boolean

  countOf(spec: BubbleSpec): number

  /**
   * Wait until a bubble matching the predicate appears; resolves with the
   * matched text. The timeout error lists the bubbles received so far, so
   * a failed wait is debuggable from the test output alone.
   */
  waitFor(spec: BubbleSpec, options?: BubbleWaitOptions): Promise<string>
}

const TAIL = 5
const LINE_LIMIT = 160

function toPredicate(spec: BubbleSpec): TextPredicate {
  if (typeof spec === 'function') return spec
  if (typeof spec === 'string') return text => text.includes(spec)
  // Unreachable for typed specs; the runtime guard stays for unvalidated callers.
  throw new TypeError('expected a predicate function or an "includes" string')
}

function clip(text: string): string {
  const oneLine = text.replace(/\n/g, '\\n')
  return oneLine.length > LINE_LIMIT ? `${oneLine.slice(0, LINE_LIMIT)}…` : oneLine
}

export function createBubbleLog(): BubbleLog {
  const entries: BubbleEntry[] = []

  return {
    /** Record one bubble. Harness-internal; send order = record order. */
    record(text) {
      entries.push({ text, at: Date.now() })
    },

    /** Snapshot of [{ text, at }] in order. */
    get entries() {
      return Object.freeze(entries.map(entry => ({ ...entry })))
    },

    /** Snapshot of bubble texts in order. */
    get texts() {
      return entries.map(entry => entry.text)
    },

    get count() {
      return entries.length
    },

    last() {
      return entries.length === 0 ? undefined : entries[entries.length - 1].text
    },

    filter(spec) {
      const pred = toPredicate(spec)
      return entries.filter(entry => pred(entry.text)).map(entry => entry.text)
    },

    find(spec) {
      const pred = toPredicate(spec)
      return entries.find(entry => pred(entry.text))?.text
    },

    has(spec) {
      const pred = toPredicate(spec)
      return entries.some(entry => pred(entry.text))
    },

    countOf(spec) {
      const pred = toPredicate(spec)
      return entries.filter(entry => pred(entry.text)).length
    },

    /**
     * Wait until a bubble matching the predicate appears; resolves with the
     * matched text. The timeout error lists the bubbles received so far, so
     * a failed wait is debuggable from the test output alone.
     */
    waitFor(spec, { timeoutMs = 15_000, intervalMs = 10 } = {}) {
      const pred = toPredicate(spec)
      // waitFor resolves only on a truthy match, so the text is defined.
      return waitFor(() => entries.find(entry => pred(entry.text))?.text, {
        timeoutMs,
        intervalMs,
        describe() {
          const lines = [`bubbles so far: ${entries.length}`]
          const start = Math.max(0, entries.length - TAIL)
          for (let index = start; index < entries.length; index += 1) {
            lines.push(`  [-${entries.length - index}] ${clip(entries[index].text)}`)
          }
          return lines.join('\n')
        },
      }) as Promise<string>
    },
  }
}
