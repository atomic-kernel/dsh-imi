import test from 'node:test'
import assert from 'node:assert/strict'

import { buildQuote, quoteSourceId } from '../src/quote.mjs'
import { emit, receiveEvent, startHarness, waitFor } from './helpers.mjs'

function messageItem(text, { type = 'text' } = {}) {
  return {
    msg_type: type,
    body: { content: JSON.stringify({ text }) },
  }
}

test('quote: parent_id wins over root_id and the quote block is prefixed per line', async (t) => {
  const { fake, core } = await startHarness(t, {
    fakeOptions: {
      onGet: (args) => ({
        code: 0,
        data: {
          items: [{
            message_id: args.path.message_id,
            body: { content: JSON.stringify({ text: 'original\nsecond line' }) },
          }],
        },
      }),
    },
  })
  emit(fake, receiveEvent({
    messageId: 'om-reply',
    parentId: 'om-parent',
    rootId: 'om-root',
    text: 'answer',
  }))

  await waitFor(() => core.length === 1)
  assert.equal(fake.state.gets.length, 1)
  assert.equal(fake.state.gets[0].path.message_id, 'om-parent')
  assert.deepEqual(core, ['> original\n> second line\nanswer'])
})

test('quote: root_id is used when parent_id is absent, but never the message itself', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'om-rooted', rootId: 'om-thread-root', text: 'hi' }))
  await waitFor(() => core.length === 1)
  assert.equal(fake.state.gets[0].path.message_id, 'om-thread-root')

  emit(fake, receiveEvent({ messageId: 'om-self-root', rootId: 'om-self-root', text: 'self' }))
  await waitFor(() => core.length === 2)
  assert.equal(fake.state.gets.length, 1)
  assert.deepEqual(core, ['> quoted\nhi', 'self'])
})

test('quote: missing, deleted, non-text or unreadable references are omitted', async (t) => {
  const responses = [
    { code: 0, data: { items: [] } },
    { code: 99991672, msg: 'permission denied' },
    new Error('deleted'),
    { code: 0, data: { items: [{ body: { content: '{"image_key":"img"}' } }] } },
  ]
  const { fake, core, logger } = await startHarness(t, {
    fakeOptions: {
      onGet: (_args, index) => {
        const response = responses[index - 1]
        if (response instanceof Error) throw response
        return response
      },
    },
  })

  for (let index = 0; index < responses.length; index += 1) {
    emit(fake, receiveEvent({
      messageId: `om-${index}`,
      parentId: `om-parent-${index}`,
      text: `body-${index}`,
    }))
    await waitFor(() => core.length === index + 1)
  }

  assert.deepEqual(core, ['body-0', 'body-1', 'body-2', 'body-3'])
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('quote unavailable (99991672)')))
})

test('quote: a hung read times out quickly and only the body is delivered', async (t) => {
  const { fake, core, logger } = await startHarness(t, {
    quoteTimeoutMs: 10,
    fakeOptions: { onGet: () => new Promise(() => {}) },
  })
  const started = Date.now()
  emit(fake, receiveEvent({ messageId: 'om-hang', parentId: 'om-parent', text: 'body' }))
  while (core.length === 0 && Date.now() - started < 500) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.deepEqual(core, ['body'])
  assert.ok(Date.now() - started < 500)
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('quote unavailable')))
})

test('quote: quoted mention placeholders are preserved and long lines truncate', async (t) => {
  const { fake, core } = await startHarness(t, {
    fakeOptions: {
      onGet: () => ({
        code: 0,
        data: {
          items: [{
            body: { content: JSON.stringify({ text: '@_user_1 original question' }) },
          }],
        },
      }),
    },
  })
  emit(fake, receiveEvent({ messageId: 'om-mention-quote', parentId: 'om-parent', text: 'go' }))
  await waitFor(() => core.length === 1)
  assert.deepEqual(core, ['> @_user_1 original question\ngo'])
})

test('quote: pure builder handles line prefixes, CRLF, truncation and surrogate safety', () => {
  assert.equal(buildQuote(messageItem('a\nb')), '> a\n> b\n')
  assert.equal(buildQuote({ body: { content: '{"text":""}' } }), '')
  assert.equal(buildQuote({ body: { content: 'not json' } }), '')
  assert.equal(buildQuote(messageItem('a\r\nb\rc')), '> a\n> b\n> c\n')

  const long = buildQuote(messageItem('x'.repeat(5000)), { maxChars: 100 })
  assert.ok(long.length <= 102)
  assert.ok(long.startsWith('> '))
  assert.ok(long.endsWith('…\n'))

  const emoji = buildQuote(messageItem(`${'a'.repeat(90)}😀 tail`), { maxChars: 100 })
  assert.ok(!/[\uD800-\uDBFF]$/.test(emoji.replace(/\n$/, '')))
  assert.throws(() => buildQuote(messageItem('x'), { maxChars: 0 }), /positive integer/)
})

test('quote: source selection ignores empty ids', () => {
  assert.equal(quoteSourceId({ message_id: 'om-1', parent_id: '', root_id: '' }), '')
  assert.equal(quoteSourceId({ message_id: 'om-1', root_id: 'om-root' }), 'om-root')
  assert.equal(quoteSourceId({ message_id: 'om-1', root_id: 'om-1' }), '')
  assert.equal(quoteSourceId({ message_id: 'om-1', parent_id: 'om-p', root_id: 'om-r' }), 'om-p')
})
