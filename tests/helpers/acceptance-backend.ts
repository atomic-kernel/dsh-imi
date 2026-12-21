// Controllable fake backend send for acceptance tests.
// Records calls at invocation time (the only order oracle we use) and lets a
// test fail, throw, or hold each send to exercise the real send chain.

import { settleMicrotasks } from './acceptance-clock.js'
import type { FakeClock } from './acceptance-clock.js'
import type { Bubble } from '../../src/backends.js'
import { bubbleToText } from '../../dist/backends/shared/src/bubble.js'

/** 一次 send 调用的记录（调用序 = 唯一使用的顺序 oracle）；text 是气泡的文本形态，media 用 bubble 断言。 */
export interface SendCall {
  seq: number
  bubble: Bubble
  text: string
  at: number | undefined
  resolve: ((ok: boolean) => void) | null
  settled: boolean
}

/** 可控的假 backend send 面。 */
export interface FakeBackend {
  send(bubble: Bubble): Promise<boolean>
  calls: SendCall[]
  texts(): string[]
  count(): number
  pending(): SendCall[]
  setDefaultResult(ok: boolean): void
  setManual(value: boolean): void
  failNext(n?: number): void
  throwNext(n?: number): void
  /** settle one manual call by seq (or by record); false when nothing left to settle. */
  resolve(seqOrCall: number | SendCall, ok?: boolean): boolean
  resolveAll(ok?: boolean): number
  waitForCount(n: number, rounds?: number): Promise<boolean>
}

export function createFakeBackend({ clock }: { clock?: FakeClock } = {}): FakeBackend {
  const calls: SendCall[] = []
  let seq = 0
  let manual = false
  let failNext = 0
  let throwNext = 0
  let defaultResult = true

  function send(bubble: Bubble): Promise<boolean> {
    const call: SendCall = {
      seq: ++seq,
      bubble,
      text: bubbleToText(bubble),
      at: clock?.now(),
      resolve: null,
      settled: false,
    }
    calls.push(call)

    if (throwNext > 0) {
      throwNext -= 1
      return Promise.reject(new Error('fake backend send threw'))
    }
    if (failNext > 0) {
      failNext -= 1
      return Promise.resolve(false)
    }
    if (manual) {
      return new Promise<boolean>(resolve => {
        call.resolve = ok => {
          call.settled = true
          resolve(ok)
        }
      })
    }
    call.settled = true
    return Promise.resolve(defaultResult)
  }

  return {
    send,
    calls,
    texts: () => calls.map(call => call.text),
    count: () => calls.length,
    pending: () => calls.filter(call => !call.settled),
    setDefaultResult(ok) { defaultResult = Boolean(ok) },
    setManual(value) { manual = Boolean(value) },
    failNext(n = 1) { failNext += n },
    throwNext(n = 1) { throwNext += n },
    resolve(seqOrCall, ok = true) {
      const call = typeof seqOrCall === 'number'
        ? calls.find(candidate => candidate.seq === seqOrCall)
        : seqOrCall
      if (!call || typeof call.resolve !== 'function' || call.settled) return false
      call.resolve(ok)
      return true
    },
    resolveAll(ok = true) {
      let resolved = 0
      for (const call of calls) {
        if (!call.settled && typeof call.resolve === 'function') {
          call.resolve(ok)
          resolved += 1
        }
      }
      return resolved
    },
    async waitForCount(n, rounds = 40) {
      for (let i = 0; i < rounds && calls.length < n; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await settleMicrotasks(2)
      }
      return calls.length >= n
    },
  }
}
