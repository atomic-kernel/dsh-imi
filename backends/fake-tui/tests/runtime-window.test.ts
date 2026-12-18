import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatError } from '../src/protocol/index.js'
import { emitDirect, emitGroup, sentTo, setupRuntime, waitFor, type Harness, type RequestScript } from './helpers.js'

const REPLY = '[窗口] 已固定在此处。'

/** A script whose requests settle only when the test calls `release` with their text. */
function deferredScript(): { script: RequestScript; release(text: string): void; pending(): string[] } {
  const waiters = new Map<string, () => void>()
  return {
    script(call) {
      return new Promise((resolve) => {
        const text = (call.data as { text: string }).text
        waiters.set(text, () => {
          waiters.delete(text)
          resolve({})
        })
      })
    },
    release(text) {
      waiters.get(text)?.()
    },
    pending: () => [...waiters.keys()],
  }
}

test('window: the first valid input pins the window; filtered messages never do', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'a1', senderId: 'bot-1', text: '@dshbot self' })
  emitGroup(fake, { id: 'a2', text: 'plain text', mentions: [] })
  emitGroup(fake, { id: 'a3', text: '@dshbot   ' })
  assert.deepEqual(core, [])
  assert.equal(await runtime.send('x'), false) // still unpinned

  emitGroup(fake, { id: 'm1', groupId: 'g2', text: '@dshbot first' }) // pins g2
  emitGroup(fake, { id: 'm2', text: '@dshbot from g1' }) // another window: silently ignored
  assert.deepEqual(core, ['first'])
  assert.equal(fake.state.requests.length, 0)
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sentTo(fake), [['g2', 'out']])
})

test('window: /set-window-here pins, replies in that chat and never reaches input', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm1', text: '@dshbot /set-window-here' })
  assert.deepEqual(core, [])
  assert.deepEqual(sentTo(fake), [['g1', REPLY]])
  assert.deepEqual(fake.state.requests[0]?.data, { groupId: 'g1', text: REPLY }) // a plain message, no quote
  emitGroup(fake, { id: 'm2', text: '@dshbot hello' })
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(sentTo(fake).at(-1), ['g1', 'ok'])
})

test('window: re-pin from another chat; a same-window re-pin also replies', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm1', text: '@dshbot seed' }) // pins g1
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here' }) // re-pin to g2
  emitGroup(fake, { id: 'm3', groupId: 'g2', text: '@dshbot /set-window-here' }) // no-op re-pin
  assert.deepEqual(core, ['seed'])
  assert.deepEqual(sentTo(fake), [
    ['g2', REPLY],
    ['g2', REPLY],
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sentTo(fake).at(-1), ['g2', 'out'])
})

test('window: three chats send the command in a row — the last one wins and each gets its receipt', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm1', text: '@dshbot seed' }) // pins g1
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here' })
  emitDirect(fake, { message: { id: 'd1', text: '/set-window-here' } })
  emitGroup(fake, { id: 'm3', groupId: 'g3', text: '@dshbot /set-window-here' })
  assert.deepEqual(core, ['seed'])
  assert.deepEqual(sentTo(fake), [
    ['g2', REPLY],
    ['dm_bot-1_u2', REPLY],
    ['g3', REPLY],
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sentTo(fake).at(-1), ['g3', 'out'])
})

test('window: a quoted command is a command; a DM command is matched on the trimmed body', async () => {
  const { fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm1', text: '@dshbot /set-window-here', replyTo: { id: 'q1', text: '旧消息' } })
  assert.deepEqual(core, []) // the platform quote never turns it into normal input
  assert.deepEqual(sentTo(fake), [['g1', REPLY]])
  emitDirect(fake, { message: { id: 'd1', text: '  /set-window-here  ' } })
  assert.deepEqual(core, [])
  assert.deepEqual(sentTo(fake).at(-1), ['dm_bot-1_u2', REPLY])
})

test('window: extra words, new lines, another case and hand-typed quote lines are not commands', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm0', text: '@dshbot seed' }) // pins g1
  emitGroup(fake, { id: 'm1', text: '@dshbot > quoted\n/set-window-here' })
  emitGroup(fake, { id: 'm2', text: '@dshbot /set-window-here now' })
  emitGroup(fake, { id: 'm3', text: '@dshbot /set-window-here\nsecond line' })
  emitGroup(fake, { id: 'm4', text: '@dshbot /Set-Window-Here' })
  assert.deepEqual(core, ['seed', '> quoted\n/set-window-here', '/set-window-here now', '/set-window-here\nsecond line', '/Set-Window-Here'])
  assert.equal(fake.state.requests.length, 0) // no receipts for non-commands
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(sentTo(fake).at(-1), ['g1', 'ok']) // the window did not move
})

test('window: the receipt does not wait for an in-flight send', async () => {
  const slow = deferredScript()
  const { runtime, fake, core } = await setupRuntime({ script: slow.script })
  emitGroup(fake, { id: 'm1', text: '@dshbot seed' }) // pins g1
  const inFlight = runtime.send('slow') // hangs until released
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(slow.pending(), ['slow'])
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here' })
  assert.deepEqual(sentTo(fake), [
    ['g1', 'slow'],
    ['g2', REPLY],
  ]) // the receipt went out while the send was still in flight
  await waitFor(() => slow.pending().includes(REPLY))
  assert.deepEqual(slow.pending(), ['slow', REPLY]) // both are in flight at the same time
  slow.release('slow')
  slow.release(REPLY)
  assert.equal(await inFlight, true)
  assert.deepEqual(core, ['seed'])
})

test('window: a send in flight when the window moves still lands in the old window', async () => {
  const slow = deferredScript()
  const { runtime, fake } = await setupRuntime({ script: slow.script })
  emitGroup(fake, { id: 'm1', text: '@dshbot seed' }) // pins g1
  const inFlight = runtime.send('slow')
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here' })
  await waitFor(() => slow.pending().includes('slow') && slow.pending().includes(REPLY))
  slow.release(REPLY)
  slow.release('slow')
  assert.equal(await inFlight, true)
  const after = runtime.send('after')
  await waitFor(() => slow.pending().includes('after'))
  slow.release('after')
  assert.equal(await after, true)
  assert.deepEqual(sentTo(fake), [
    ['g1', 'slow'],
    ['g2', REPLY],
    ['g2', 'after'],
  ])
})

test('window: a failed receipt only logs; the window stays pinned and later sends go there', async () => {
  const { runtime, fake, logger } = await setupRuntime({
    script: (call) => {
      if ((call.data as { text: string }).text === REPLY) throw new ChatError('INTERNAL', '服务器内部错误')
      return {}
    },
  })
  emitGroup(fake, { id: 'm1', groupId: 'g2', text: '@dshbot /set-window-here' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(sentTo(fake), [['g2', REPLY]]) // sent exactly once
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('固定回执未能送达')))
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sentTo(fake).at(-1), ['g2', 'out'])
})

test('window: allowedUsers rejects the command — outsiders cannot move the window', async () => {
  const { runtime, fake, core } = await setupRuntime({ config: { allowedUsers: ['alice'] } })
  emitGroup(fake, { id: 'm1', senderUsername: 'bob', text: '@dshbot /set-window-here' })
  emitDirect(fake, { message: { id: 'd1', senderUsername: 'bob', text: '/set-window-here' } })
  assert.deepEqual(core, [])
  assert.equal(fake.state.requests.length, 0)
  assert.equal(await runtime.send('x'), false) // still unpinned
  emitGroup(fake, { id: 'm2', senderUsername: 'alice', text: '@dshbot /set-window-here' })
  assert.deepEqual(sentTo(fake), [['g1', REPLY]])
  assert.equal(await runtime.send('x'), true)
})

test('stop: commands after stop are ignored — no pin move, no receipt', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm1', text: '@dshbot seed' }) // pins g1
  await runtime.stop()
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here' })
  emitDirect(fake, { message: { id: 'd1', text: '/set-window-here' } })
  assert.deepEqual(core, ['seed'])
  assert.equal(fake.state.requests.length, 0)
})

test('stop: a receipt in flight is abandoned without a log line', async () => {
  const hanging = deferredScript()
  const harness: Harness = await setupRuntime({ script: hanging.script })
  emitGroup(harness.fake, { id: 'm1', text: '@dshbot /set-window-here' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  await harness.runtime.stop() // the fake fails the in-flight receipt with CLOSED
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(harness.logger.entries.some((entry) => entry.message.includes('固定回执未能送达')), false)
})
