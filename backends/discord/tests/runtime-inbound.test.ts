import assert from 'node:assert/strict'
import test from 'node:test'

import type { Bubble } from '../../../src/backends.js'
import { textBubble } from '../../shared/src/bubble.js'
import {
  BOT_ID,
  CDN_URL,
  OTHER_USER_ID,
  USER_ID,
  attachment,
  dmChannel,
  dmMessage,
  guildMessage,
  makeFixture,
  replyMessage,
  settle,
  startFixture,
} from './helpers.js'

const MENTION = `<@${BOT_ID}>`
const IMAGE = '[图片: 平台不支持下载]'
const FILE = (name: string): string => `[文件 ${name}: 平台不支持下载]`
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PDF_URL = 'https://cdn.discordapp.com/attachments/1/2/x.pdf'
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a])

/** A DM carrying `attachments` and no text unless `content` is given. */
function attachmentMessage({ id = 'm1', content = '', attachments = [], message = {} }: { id?: string; content?: string; attachments?: unknown[]; message?: Record<string, unknown> }) {
  return dmMessage({ id, content, message: { attachments, ...message } })
}

test('a DM reaches input as one call, in arrival order, and pins its channel', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', content: 'first' }))
  fixture.gateway.message(dmMessage({ id: '2', content: 'second\nline' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['first', 'second\nline'])
  assert.deepEqual(fixture.logger.infos().filter((line) => line.includes('accepted')), [
    '[dsh-imi:backend:discord] accepted DM message from user 100000000000000002',
    '[dsh-imi:backend:discord] accepted DM message from user 100000000000000002',
  ])
  assert.equal(await fixture.runtime.send(textBubble('reply')), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.channelId), [dmChannel()])
})

test('guild messages reach input only when the bot is mentioned; the mention is stripped', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', content: `${MENTION} hi <@${OTHER_USER_ID}>` }))
  fixture.gateway.message(guildMessage({ id: '2', content: 'no mention', mentions: [] }))
  fixture.gateway.message(guildMessage({ id: '3', content: MENTION }))
  await settle()
  assert.deepEqual(fixture.inputs, ['hi <@100000000000000003>'])
})

test('messages from the bot itself, other bots, webhooks and other types are ignored', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', userId: BOT_ID }))
  fixture.gateway.message(dmMessage({ id: '2', message: { author: { id: '5', bot: true } } }))
  fixture.gateway.message(dmMessage({ id: '3', message: { webhook_id: '9' } }))
  fixture.gateway.message(dmMessage({ id: '4', message: { type: 7 } }))
  fixture.gateway.message(dmMessage({ id: '5', content: '', message: { sticker_items: [{ id: 's' }] } }))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.deepEqual(fixture.fetchCalls, [], 'nothing of an ignored message is downloaded')
})

test('messages before READY have no bot id yet and are ignored', async (t) => {
  const fixture = makeFixture()
  await fixture.runtime.start()
  t.after(() => fixture.runtime.stop())
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  fixture.gateway.ready()
  fixture.gateway.message(dmMessage({ id: '2' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['hello'])
})

test('allowedUsers: an empty list allows everyone; a non-empty list rejects others with a warning', async (t) => {
  const open = await startFixture(t)
  open.gateway.message(dmMessage({ id: '1', userId: '777' }))
  await settle()
  assert.deepEqual(open.inputs, ['hello'])

  const restricted = await startFixture(t, { config: { allowedUsers: [USER_ID] } })
  restricted.gateway.message(dmMessage({ id: '1', userId: '777', content: 'let me in', message: { attachments: [attachment()] } }))
  await settle()
  assert.deepEqual(restricted.inputs, [])
  assert.deepEqual(restricted.fetchCalls, [], 'a rejected message never downloads')
  assert.match(restricted.logger.warns().join('\n'), /ignored message from user 777: not in allowedUsers/)
  restricted.gateway.message(dmMessage({ id: '2' }))
  await settle()
  assert.deepEqual(restricted.inputs, ['hello'])
})

test('a reply carries the body plus a separate quote bubble (no "> ")', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(replyMessage({ quoted: 'earlier\nlines', content: 'now' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['now'])
  assert.deepEqual(fixture.quotes, ['earlier\nlines'])
  assert.deepEqual(fixture.quoteBubbles, [[{ type: 'text', text: 'earlier\nlines' }]])
})

test('once pinned, messages from other channels are ignored silently; /set-window-here re-pins anywhere', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-alice', userId: 'alice', content: 'from alice' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['from alice'])
  fixture.logger.entries.length = 0

  // Another DM and a guild channel are other windows: no input, no log, no download.
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-bob', userId: 'bob', content: 'from bob' }))
  fixture.gateway.message(guildMessage({ id: '3', channelId: 'guild-1', userId: 'bob', content: `${MENTION} in a guild` }))
  fixture.gateway.message(dmMessage({ id: '7', channelId: 'dm-bob', userId: 'bob', content: '', message: { attachments: [attachment()] } }))
  await settle()
  assert.deepEqual(fixture.inputs, ['from alice'])
  assert.deepEqual(fixture.logger.entries, [])
  assert.deepEqual(fixture.fetchCalls, [])

  // The command is intercepted before the window filter and pins the new channel.
  fixture.gateway.message(dmMessage({ id: '4', channelId: 'dm-bob', userId: 'bob', content: '/set-window-here' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['from alice'], 'the command never reaches input')
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => [call.channelId, call.content]), [['dm-bob', '[窗口] 已固定在此处。']])

  fixture.gateway.message(dmMessage({ id: '5', channelId: 'dm-bob', userId: 'bob', content: 'now here' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['from alice', 'now here'])
  fixture.gateway.message(dmMessage({ id: '6', channelId: 'dm-alice', userId: 'alice', content: 'old window' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['from alice', 'now here'])
})

test('the command matches the stripped body exactly; anything else is ordinary input', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', channelId: 'g1', content: `${MENTION} /set-window-here` }))
  await settle()
  assert.deepEqual(fixture.inputs, [], 'the guild form with the mention is the command')
  assert.equal(fixture.api.state.sendCalls.at(-1)?.channelId, 'g1')

  fixture.gateway.message(guildMessage({ id: '2', channelId: 'g1', content: `${MENTION} /set-window-here now` }))
  fixture.gateway.message(guildMessage({ id: '3', channelId: 'g1', content: `${MENTION} /set-window-here\nextra` }))
  await settle()
  assert.deepEqual(fixture.inputs, ['/set-window-here now', '/set-window-here\nextra'])

  // A reply whose body is the command is still the command (it re-pins to its own channel).
  fixture.gateway.message(replyMessage({ id: '4', channelId: 'dm-r', content: '/set-window-here', quoted: 'q' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['/set-window-here now', '/set-window-here\nextra'])
  assert.equal(fixture.api.state.sendCalls.at(-1)?.channelId, 'dm-r')

  // A user-typed quote line is body, not a command.
  fixture.gateway.message(dmMessage({ id: '5', channelId: 'dm-r', content: '> /set-window-here' }))
  await settle()
  assert.equal(fixture.inputs.at(-1), '> /set-window-here')
})

test('the command with an attachment is still the command: the attachment is never downloaded', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', channelId: 'g1', content: `${MENTION} /set-window-here`, message: { attachments: [attachment()] } }))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.api.state.sendCalls.at(-1)?.channelId, 'g1')
  assert.deepEqual(fixture.fetchCalls, [])
})

test('the command is still the command when the allowedUsers list rejects the sender', async (t) => {
  const fixture = await startFixture(t, { config: { allowedUsers: [USER_ID] } })
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-x', userId: 'stranger', content: '/set-window-here' }))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.api.state.sendCalls.length, 0, 'no receipt for a rejected sender')
})

test('the receipt is sent once, does not call input, and survives a failed send', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => Promise.reject(new Error('boom')) } })
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-a', content: '/set-window-here' }))
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 1)
  assert.deepEqual(fixture.inputs, [])
  assert.match(fixture.logger.warns().join('\n'), /receipt was not sent/)
  // The pin stands despite the failed receipt.
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-a', content: 'after' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['after'])
})

test('a duplicate MESSAGE_CREATE is processed once', async (t) => {
  const fixture = await startFixture(t)
  const message = attachmentMessage({ id: '1', attachments: [attachment()] })
  fixture.gateway.message(message)
  fixture.gateway.message(message)
  await settle()
  assert.equal(fixture.bubbles.length, 1)
  assert.equal(fixture.fetchCalls.length, 1)
})

test('the first valid message pins its channel even when a rejected message arrived earlier', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', channelId: 'guild-noise', content: 'no mention', mentions: [] }))
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-real', content: 'real' }))
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('out')), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.channelId), ['dm-real'])
})

test('the pin is in place synchronously; input itself runs on the arrival chain, after the downloads', async (t) => {
  const sends: string[] = []
  const fixture = await startFixture(t, {
    input: (bubble) => {
      if (bubble[0]?.type === 'text' && bubble[0].text === 'ping') void fixture.runtime.send(textBubble('pong')).then((ok) => sends.push(`${ok}`))
    },
  })
  fixture.gateway.message(dmMessage({ id: '1', content: 'ping' }))
  assert.deepEqual(fixture.bubbles, [], 'input is not called synchronously any more')
  await settle()
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['pong'], 'a reply from inside input finds the output point')
  assert.deepEqual(sends, ['true'])
})

// ---- inbound media (design §11.3, §11.4) ----

test('a DM image is downloaded whole and reaches input as one image part', async (t) => {
  const fixture = await startFixture(t, { downloads: { [CDN_URL]: PNG } })
  fixture.gateway.message(attachmentMessage({ attachments: [attachment()] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'image', data: PNG, mediaType: 'image/png', name: 'x.png' }]])
  assert.equal(fixture.fetchCalls.length, 1)
  assert.equal(fixture.fetchCalls[0]?.url, CDN_URL)
  assert.equal(fixture.fetchCalls[0]?.init?.headers, undefined, 'no Authorization header on the CDN')
  assert.equal(fixture.fetchCalls[0]?.init?.method, 'GET')
  assert.equal(fixture.fetchCalls[0]?.init?.redirect, 'follow')
  assert.deepEqual(fixture.stageCalls, [], 'an image is never staged')
  assert.equal(await fixture.runtime.send(textBubble('ok')), true, 'a pure image pins the window')
  assert.equal(fixture.api.state.sendCalls[0]?.channelId, dmChannel())
})

test('a DM file streams through stage into one file part; input waits for it', async (t) => {
  const order: string[] = []
  const fixture = await startFixture(t, {
    downloads: { [PDF_URL]: PDF },
    stage: async (name, data) => {
      const chunks: Uint8Array[] = []
      for await (const chunk of data) chunks.push(chunk)
      order.push(`stage:${name}:${chunks.length}`)
      return '/staged/x.pdf'
    },
    input: () => order.push('input'),
  })
  fixture.gateway.message(attachmentMessage({ attachments: [attachment({ url: PDF_URL, filename: 'x.pdf', content_type: 'application/pdf', size: PDF.byteLength })] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'file', path: '/staged/x.pdf', name: 'x.pdf' }]])
  assert.deepEqual(order, ['stage:x.pdf:2', 'input'], 'the stream arrives in chunks, and input comes after stage resolved')
})

test('the default fake stage sees the whole stream in several chunks', async (t) => {
  const fixture = await startFixture(t, { downloads: { [PDF_URL]: PDF } })
  fixture.gateway.message(attachmentMessage({ attachments: [attachment({ url: PDF_URL, filename: 'x.pdf', content_type: 'application/pdf' })] }))
  await settle()
  const [call] = fixture.stageCalls
  assert.equal(call?.name, 'x.pdf')
  assert.ok(call!.chunks.length >= 2)
  assert.deepEqual(Buffer.concat(call!.chunks), Buffer.from(PDF))
  assert.deepEqual(fixture.bubbles, [[{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }]])
})

test('text and attachments share one bubble: text first, then the attachments in order', async (t) => {
  const fixture = await startFixture(t, { downloads: { [CDN_URL]: PNG, [PDF_URL]: PDF } })
  fixture.gateway.message(attachmentMessage({ id: '1', content: 'look', attachments: [attachment()] }))
  fixture.gateway.message(attachmentMessage({ id: '2', content: 'all', attachments: [attachment(), attachment({ url: PDF_URL, filename: 'x.pdf', content_type: 'application/pdf' })] }))
  fixture.gateway.message(attachmentMessage({
    id: '3',
    attachments: [attachment(), attachment({ url: PDF_URL, filename: 'x.pdf', content_type: 'application/pdf' })],
  }))
  await settle()
  const image = { type: 'image', data: PNG, mediaType: 'image/png', name: 'x.png' }
  const file = { type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: 'look' }, image], [{ type: 'text', text: 'all' }, image, file], [image, { ...file, path: '/fake/inbound/2-x.pdf' }]])
})

test('an @bot message with an image in a guild is input with the stripped text', async (t) => {
  const fixture = await startFixture(t, { downloads: { [CDN_URL]: PNG } })
  fixture.gateway.message(guildMessage({ id: '1', content: `${MENTION} what is this`, message: { attachments: [attachment()] } }))
  await settle()
  assert.equal(fixture.bubbles[0]?.[0]?.type, 'text')
  assert.equal(fixture.bubbles[0]?.[0]?.text, 'what is this')
  assert.equal(fixture.bubbles[0]?.[1]?.type, 'image')
})

test('voice and video become a line of text (also on their own); stickers and embeds are ignored', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(attachmentMessage({ id: '1', message: { flags: 8192 }, attachments: [attachment({ content_type: 'audio/ogg', filename: 'voice-message.ogg' })] }))
  fixture.gateway.message(attachmentMessage({ id: '2', attachments: [attachment({ content_type: 'video/mp4', filename: 'clip.mp4' })] }))
  fixture.gateway.message(attachmentMessage({ id: '3', content: 'look', attachments: [attachment({ content_type: 'video/mp4', filename: 'clip.mp4' })] }))
  fixture.gateway.message(attachmentMessage({ id: '4', message: { sticker_items: [{ id: 's', name: 'x', format_type: 1 }], embeds: [{ title: 'preview' }] } }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: '[语音]' }], [{ type: 'text', text: '[视频]' }], [{ type: 'text', text: 'look\n[视频]' }]])
  assert.deepEqual(fixture.fetchCalls, [], 'voice and video are never downloaded')
  assert.equal(await fixture.runtime.send(textBubble('ok')), true, 'a pure voice message is input and pins the window')
})

test('a bare @bot quoting a message is input: an empty bubble plus the quote, and it pins the window', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', content: MENTION, message: { referenced_message: { content: 'q' } } }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[]])
  assert.deepEqual(fixture.quotes, ['q'])
  assert.equal(await fixture.runtime.send(textBubble('reply')), true, 'the quoted message alone is a valid input')
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.channelId), ['guild-channel'])
})

test('a non-https URL is a download failure: placeholder, no request', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(attachmentMessage({ content: 'look', attachments: [attachment({ url: 'http://cdn.example/x.png' })] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: `look\n${IMAGE}` }]])
  assert.deepEqual(fixture.fetchCalls, [])
  assert.match(fixture.logger.warns().join('\n'), /inbound image download failed \(image download URL is not https\)/)
})

test('a failed download leaves a placeholder for that attachment only, merged with the text before it', async (t) => {
  const cases: { name: string; downloads: Record<string, unknown>; url?: string; expected: RegExp }[] = [
    { name: 'HTTP 404', downloads: {}, expected: /HTTP 404/ },
    { name: 'network error', downloads: { [CDN_URL]: new TypeError('fetch failed') }, expected: /fetch failed/ },
  ]
  for (const { name, downloads, expected } of cases) {
    const fixture = await startFixture(t, { downloads: downloads as Record<string, import('./helpers.js').Download> })
    fixture.gateway.message(attachmentMessage({ content: 'look', attachments: [attachment()] }))
    await settle()
    assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: `look\n${IMAGE}` }]], name)
    assert.match(fixture.logger.warns().join('\n'), expected)
  }
})

test('a rejected stage is a download failure too', async (t) => {
  const fixture = await startFixture(t, {
    downloads: { [PDF_URL]: PDF },
    stage: async () => {
      throw new Error('disk full')
    },
  })
  fixture.gateway.message(attachmentMessage({ attachments: [attachment({ url: PDF_URL, filename: 'x.pdf', content_type: 'application/pdf' })] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: FILE('x.pdf') }]])
  assert.match(fixture.logger.warns().join('\n'), /inbound file download failed \(disk full\)/)
})

test('a pure image whose download fails is still input and still pins the window', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(attachmentMessage({ attachments: [attachment()] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: IMAGE }]])
  assert.equal(await fixture.runtime.send(textBubble('ok')), true)
})

test('two images, the second failing: the first is kept, the second becomes a placeholder', async (t) => {
  const other = 'https://cdn.discordapp.com/attachments/1/2/y.png'
  const fixture = await startFixture(t, { downloads: { [CDN_URL]: PNG } })
  fixture.gateway.message(attachmentMessage({ attachments: [attachment(), attachment({ url: other, id: 'a2', filename: 'y.png' })] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'image', data: PNG, mediaType: 'image/png', name: 'x.png' }, { type: 'text', text: IMAGE }]])
  assert.deepEqual(fixture.fetchCalls.map((call) => call.url), [CDN_URL, other])
})

test('a download that exceeds downloadTimeoutMs is aborted and leaves a placeholder', async (t) => {
  const fixture = await startFixture(t, {
    downloadTimeoutMs: 20,
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('download aborted'), { name: 'AbortError' })), { once: true })
    }),
  })
  fixture.gateway.message(attachmentMessage({ content: 'slow', attachments: [attachment()] }))
  await settle()
  assert.deepEqual(fixture.bubbles, [], 'still downloading')
  await new Promise((resolve) => setTimeout(resolve, 60))
  await settle()
  assert.equal(fixture.fetchCalls[0]?.init?.signal?.aborted, true)
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: `slow\n${IMAGE}` }]])
  assert.match(fixture.logger.warns().join('\n'), /inbound image download failed \(download aborted\)/)
})

// ---- quoted media (design §11.5) ----

test('a reply to an image carries the image as the quote bubble; body attachments download first', async (t) => {
  const quoteUrl = 'https://cdn.discordapp.com/attachments/1/2/quoted.png'
  const fixture = await startFixture(t, { downloads: { [quoteUrl]: PNG, [CDN_URL]: PDF } })
  const referenced = { id: 'q1', channel_id: dmChannel(), author: { id: OTHER_USER_ID }, content: '', attachments: [attachment({ url: quoteUrl, id: 'aq', filename: 'quoted.png' })] }
  fixture.gateway.message(replyMessage({ content: 'what is this', referenced }))
  fixture.gateway.message(replyMessage({ id: 'r2', content: '', referenced, message: { attachments: [attachment({ url: CDN_URL, filename: 'x.pdf', content_type: 'application/pdf' })] } }))
  await settle()
  assert.deepEqual(fixture.quoteBubbles, [[{ type: 'image', data: PNG, mediaType: 'image/png', name: 'quoted.png' }], [{ type: 'image', data: PNG, mediaType: 'image/png', name: 'quoted.png' }]])
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: 'what is this' }], [{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }]])
  assert.deepEqual(fixture.fetchCalls.map((call) => call.url), [quoteUrl, CDN_URL, quoteUrl], 'the body comes first, the quote after')
})

test('a reply to "text + file" quotes both; a failed quote download leaves a placeholder in the quote', async (t) => {
  const quoteUrl = 'https://cdn.discordapp.com/attachments/1/2/notes.pdf'
  const fixture = await startFixture(t, { downloads: { [quoteUrl]: PDF } })
  fixture.gateway.message(replyMessage({
    content: 'compare',
    quoted: 'notes',
    referenced: { id: 'q1', content: 'notes', attachments: [attachment({ url: quoteUrl, filename: 'notes.pdf', content_type: 'application/pdf' })] },
  }))
  fixture.gateway.message(replyMessage({ id: 'r2', content: 'and this', referenced: { id: 'q2', content: '', attachments: [attachment()] } }))
  await settle()
  assert.deepEqual(fixture.quoteBubbles, [
    [{ type: 'text', text: 'notes' }, { type: 'file', path: '/fake/inbound/1-notes.pdf', name: 'notes.pdf' }],
    [{ type: 'text', text: IMAGE }],
  ])
})

test('a reply without a snapshot, to a deleted message, or to a text-only message has no quote media', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(replyMessage({ id: '1', content: 'a', referenced: null }))
  fixture.gateway.message(replyMessage({ id: '2', content: 'b', message: { referenced_message: undefined } }))
  fixture.gateway.message(replyMessage({ id: '3', content: 'c', quoted: 'just text' }))
  await settle()
  assert.deepEqual(fixture.quotes, ['', '', 'just text'])
  assert.deepEqual(fixture.fetchCalls, [])
})

test('a forwarded message has no quote; its own text and attachments are processed', async (t) => {
  const fixture = await startFixture(t, { downloads: { [CDN_URL]: PNG } })
  fixture.gateway.message(dmMessage({
    id: 'f1',
    content: 'fw',
    message: {
      type: 0,
      message_reference: { type: 1, message_id: 'o1', channel_id: 'other', guild_id: '600' },
      message_snapshots: [{ message: { content: 'original', attachments: [attachment({ url: 'https://cdn.discordapp.com/attachments/9/9/never.png' })] } }],
      attachments: [attachment()],
    },
  }))
  await settle()
  assert.deepEqual(fixture.quoteBubbles, [[]])
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: 'fw' }, { type: 'image', data: PNG, mediaType: 'image/png', name: 'x.png' }]])
  assert.deepEqual(fixture.fetchCalls.map((call) => call.url), [CDN_URL], 'the snapshot is not expanded')
})

// ---- arrival order and stop (design §11.4) ----

test('downloads keep the arrival order: a slow file holds back a later plain text', async (t) => {
  let release: (response: Response) => void = () => {}
  const fixture = await startFixture(t, {
    fetch: () => new Promise<Response>((resolve) => {
      release = resolve
    }),
  })
  fixture.gateway.message(attachmentMessage({ id: '1', attachments: [attachment({ url: PDF_URL, filename: 'x.pdf', content_type: 'application/pdf' })] }))
  await settle()
  assert.equal(fixture.fetchCalls.length, 1, 'the first message is downloading')
  fixture.gateway.message(dmMessage({ id: '2', content: 'second' }))
  await settle()
  assert.deepEqual(fixture.bubbles, [], 'the second message waits on the chain')
  release(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
  await settle()
  assert.deepEqual(fixture.bubbles, [[{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }], [{ type: 'text', text: 'second' }]])
})

test('/set-window-here from another chat is intercepted while a download is in flight', async (t) => {
  let release: (response: Response) => void = () => {}
  const fixture = await startFixture(t, { fetch: () => new Promise<Response>((resolve) => { release = resolve }) })
  fixture.gateway.message(attachmentMessage({ id: '1', attachments: [attachment()] }))
  await settle()
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-bob', userId: 'bob', content: '/set-window-here' }))
  await settle()
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.channelId), ['dm-bob'], 'the command does not wait for the chain')
  release(new Response(PNG, { status: 200 }))
  await settle()
  assert.equal(fixture.bubbles.length, 1, 'the message accepted before the re-pin still reaches input')
  assert.equal(await fixture.runtime.send(textBubble('later')), true)
  assert.equal(fixture.api.state.sendCalls.at(-1)?.channelId, 'dm-bob', 'the pin moved')
})

test('stop aborts the download in flight: no input, no warning, the request signal is aborted', async (t) => {
  const fixture = await startFixture(t, {
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('download aborted'), { name: 'AbortError' })), { once: true })
    }),
  })
  fixture.gateway.message(attachmentMessage({ content: 'look', attachments: [attachment()] }))
  await settle()
  assert.equal(fixture.fetchCalls.length, 1)
  await fixture.runtime.stop()
  await settle()
  assert.equal(fixture.fetchCalls[0]?.init?.signal?.aborted, true)
  assert.deepEqual(fixture.bubbles, [])
  assert.equal(fixture.logger.warns().filter((line) => /download failed/.test(line)).length, 0, 'stopping is not a failure')
})

test('after stop a queued message is not processed', async (t) => {
  let release: (response: Response) => void = () => {}
  const fixture = await startFixture(t, { fetch: () => new Promise<Response>((resolve) => { release = resolve }) })
  fixture.gateway.message(attachmentMessage({ id: '1', attachments: [attachment()] }))
  await settle()
  fixture.gateway.message(dmMessage({ id: '2', content: 'second' }))
  await fixture.runtime.stop()
  release(new Response(PNG, { status: 200 }))
  await settle()
  assert.deepEqual(fixture.bubbles, [])
})

test('a core input that throws is logged and does not break the chain', async (t) => {
  const fixture = await startFixture(t, {
    input: (bubble: Bubble) => {
      if (bubble[0]?.type === 'text' && bubble[0].text === 'boom') throw new Error('core said no')
    },
  })
  fixture.gateway.message(dmMessage({ id: '1', content: 'boom' }))
  fixture.gateway.message(dmMessage({ id: '2', content: 'fine' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['boom', 'fine'])
  assert.match(fixture.logger.warns().join('\n'), /core input threw \(core said no\)/)
})
