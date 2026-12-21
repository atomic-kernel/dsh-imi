import assert from 'node:assert/strict'
import test from 'node:test'

import { textBubble } from '../../shared/src/bubble.js'
import { SlackApiError } from '../src/api.js'
import {
  BOT_USER_ID,
  BOT_TOKEN,
  OTHER_USER_ID,
  PNG_DOWNLOAD_URL,
  USER_ID,
  byteResponse,
  dm,
  envelope,
  file,
  hangUntilAbortedResponse,
 mention,
  settle,
 startFixture,
  type DownloadAction,
  type SendAction,
  type TestHooks,
} from './helpers.js'

async function ready(t: TestHooks, options: Parameters<typeof startFixture>[1] = {}): Promise<ReturnType<typeof startFixture>> {
  const fixture = await startFixture(t, options)
  fixture.logger.entries.length = 0
  return fixture
}

const PNG = { type: 'image', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', name: 'a.png' }
const PLACEHOLDER_IMAGE = '[图片: 平台不支持下载]'

test('runtime: start verifies the bot token, opens the socket and logs ready after hello', async (t) => {
  const fixture = await startFixture(t)
  assert.equal(fixture.state.authCalls, 1, 'auth.test runs once on the normal path')
  assert.equal(fixture.state.openCalls, 1)
  assert.equal(fixture.sockets[0]?.url.startsWith('wss://'), true)
  assert.ok(fixture.logger.infos().some((line) => new RegExp(`ready as ${BOT_USER_ID} \\(team `).test(line)), fixture.logger.infos().join('\n'))
})

test('runtime: event envelopes are acked by the connection', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  assert.equal(fixture.sockets[0]?.sent.length, 1)
  assert.match(fixture.sockets[0]?.sent[0] ?? '', /^\{"envelope_id":"env-\d+"\}$/)
})

test('runtime: a DM becomes input and pins the window to that DM', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: 'hello', channel: 'D100DM' })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: 'hello' }]])
  assert.ok(fixture.logger.infos().some((line) => line.includes(`accepted DM message from user ${USER_ID}`)))
  assert.equal(await fixture.runtime.send(textBubble('reply')), true)
  assert.equal(fixture.state.sends[0]?.channel, 'D100DM')
  assert.equal(fixture.state.sends[0]?.threadTs, null)
})

test('runtime: an app_mention in a channel becomes input without the bot mention', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> please do it <@${OTHER_USER_ID}>` })))
  await fixture.nextInput()
  assert.deepEqual(fixture.inputs, ['please do it <@U200BOB>'])
  assert.ok(fixture.logger.infos().some((line) => line.includes(`accepted channel message from user ${USER_ID}`)))
  assert.equal(await fixture.runtime.send(textBubble('reply')), true)
  assert.equal(fixture.state.sends[0]?.channel, 'C100CHAN')
  assert.equal(fixture.state.sends[0]?.threadTs, null)
})

test('runtime: events that are not user input never reach input', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  const dropped = [
    dm({ event: { type: 'message', channel_type: 'channel' } }),
    { type: 'event_callback', event_id: 'EvR', event: { type: 'reaction_added', user: USER_ID, channel: 'D100DM', ts: '1' } },
    dm({ event: { bot_id: 'B1' } }),
    dm({ event: { app_id: 'A1' } }),
    dm({ user: BOT_USER_ID }),
    dm({ event: { subtype: 'message_changed' } }),
    dm({ event: { subtype: 'channel_join' } }),
    mention({ event: { subtype: 'thread_broadcast' } }),
    dm({ event: { subtype: 'file_share' }, text: null }),
    dm({ text: null }),
    mention({ text: `<@${BOT_USER_ID}>` }),
    dm({ text: '   ' }),
  ]
  for (const payload of dropped) socket?.frame(envelope(payload))
  await settle()
  assert.deepEqual(fixture.bubbles, [])
  assert.deepEqual(fixture.state.downloads, [], 'nothing was downloaded for them')
  // A file_share with a caption is user text.
  socket?.frame(envelope(dm({ event: { subtype: 'file_share' }, text: 'see attached' })))
  await fixture.nextInput()
  assert.deepEqual(fixture.inputs, ['see attached'])
})

test('runtime: when auth.test fails transiently in start, the loop retries it before connecting', async (t) => {
  let authCalls = 0
  const fixture = await startFixture(t, {
    apiOptions: {
      auth: () => {
        authCalls += 1
        return authCalls === 1
          ? Promise.reject(new Error('network down'))
          : Promise.resolve({ userId: BOT_USER_ID, teamId: 'T1', scopes: [] })
      },
    },
  })
  assert.equal(authCalls, 2)
  assert.ok(fixture.logger.warns().some((line) => line.includes('could not verify the bot token')))
  fixture.sockets[0]?.frame(envelope(dm()))
  await fixture.nextInput()
  assert.deepEqual(fixture.inputs, ['hello'])
})

test('runtime: users outside allowedUsers are ignored with a warning', async (t) => {
  const fixture = await ready(t, { config: { allowedUsers: [USER_ID] } })
  fixture.sockets[0]?.frame(envelope(dm({ user: OTHER_USER_ID, text: 'let me in' })))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.ok(fixture.logger.warns().some((line) => line.includes(`ignored message from user ${OTHER_USER_ID}: not in allowedUsers`)))
  fixture.sockets[0]?.frame(envelope(dm({ text: 'hi' })))
  await fixture.nextInput()
  assert.deepEqual(fixture.inputs, ['hi'])
})

test('runtime: a thread reply carries no quote block; typed > lines stay in the body', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: '> quoted by hand\nanswer', threadTs: '1000.000001' })))
  await fixture.nextInput()
  assert.deepEqual(fixture.inputs, ['> quoted by hand\nanswer'])
  assert.equal(await fixture.runtime.send(textBubble('reply')), true)
  assert.equal(fixture.state.sends[0]?.threadTs, '1000.000001', 'the reply goes into the same thread')
})

test('runtime: input order follows arrival order', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first' })))
  socket?.frame(envelope(dm({ text: 'second' })))
  socket?.frame(envelope(dm({ text: 'third' })))
  await Promise.all([fixture.nextInput(), fixture.nextInput(), fixture.nextInput()])
  assert.deepEqual(fixture.inputs, ['first', 'second', 'third'])
})

test('runtime: once pinned, messages from other windows are ignored', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  socket?.frame(envelope(dm({ text: 'other dm', channel: 'D200DM' })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> channel root` })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> in a thread`, threadTs: '1' })))
  socket?.frame(envelope(dm({ text: 'dm thread', threadTs: '2' })))
  await settle()
  assert.deepEqual(fixture.inputs, ['first'])
})

test('runtime: the channel top level and each of its threads are separate windows', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> root`, ts: '100' })))
  // A second root mention belongs to the same window (the channel top level).
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> root again`, ts: '200' })))
  // A mention inside a thread is another window.
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> thread`, threadTs: '100', ts: '101' })))
  await settle()
  assert.deepEqual(fixture.inputs, ['root', 'root again'])
})

test('runtime: /set-window-here re-pins from any window and sends the receipt there', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> /set-window-here`, channel: 'C200CHAN', ts: '200' })))
  await fixture.nextInput()
  assert.deepEqual(fixture.inputs, ['first'], 'the command never reaches input')
  assert.deepEqual(
    fixture.state.sends.map((send) => [send.channel, send.threadTs, send.text]),
    [['C200CHAN', null, '[窗口] 已固定在此处。']],
  )
  await fixture.clock.advance(1_000)
  assert.equal(await fixture.runtime.send(textBubble('next')), true)
  assert.equal(fixture.state.sends.at(-1)?.channel, 'C200CHAN', 'later output goes to the new window')
})

test('runtime: the receipt for a thread window is posted into the thread', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> /set-window-here`, threadTs: '300', ts: '301' })))
  assert.equal(fixture.state.sends[0]?.channel, 'C100CHAN')
  assert.equal(fixture.state.sends[0]?.threadTs, '300')
})

test('runtime: command recognition', async (t) => {
  const cases = [
    { payload: mention({ text: `<@${BOT_USER_ID}> /set-window-here now` }), input: '/set-window-here now' },
    { payload: mention({ text: `<@${BOT_USER_ID}> /set-window-here\nextra` }), input: '/set-window-here\nextra' },
    // A DM keeps its mention text, so this is not the bare command.
    { payload: dm({ text: `<@${BOT_USER_ID}> /set-window-here` }), input: `<@${BOT_USER_ID}> /set-window-here` },
  ]
  for (const { payload, input } of cases) {
    const fixture = await ready(t)
    fixture.sockets[0]?.frame(envelope(payload))
    await fixture.nextInput()
    assert.deepEqual(fixture.inputs, [input])
    assert.equal(fixture.state.sends.length, 0, 'not the command: no receipt')
  }
  const bare = await ready(t)
  bare.sockets[0]?.frame(envelope(dm({ text: '  /set-window-here  ', channel: 'D400DM' })))
  await settle()
  assert.deepEqual(bare.inputs, [])
  assert.equal(bare.state.sends.length, 1, 'a bare DM command is the command')
  assert.equal(bare.state.sends[0]?.channel, 'D400DM')
})

test('runtime: a mention directly followed by the command is still the command', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}>/set-window-here` })))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.state.sends.length, 1)
})

test('runtime: a command from a user outside allowedUsers is ignored', async (t) => {
  const fixture = await ready(t, { config: { allowedUsers: [USER_ID] } })
  fixture.sockets[0]?.frame(envelope(dm({ user: OTHER_USER_ID, text: '/set-window-here', channel: 'D300DM' })))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.state.sends.length, 0)
  assert.equal(await fixture.runtime.send(textBubble('x')), false, 'the window was not pinned')
})

test('runtime: running the command again in the pinned window pins again and sends another receipt', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first' })))
  assert.equal(await fixture.runtime.send(textBubble('reply')), true)
  socket?.frame(envelope(dm({ text: '/set-window-here' })))
  assert.equal(fixture.state.sends.length, 1, 'the receipt waits for the channel pacing slot')
  await fixture.clock.advance(1_000)
  assert.equal(fixture.state.sends.length, 2)
  assert.equal(fixture.state.sends[1]?.text, '[窗口] 已固定在此处。')
  assert.equal(fixture.state.sends[1]?.channel, 'D100DM')
})

test('runtime: a duplicate event_id is processed once', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  const payload = dm({ eventId: 'EvSame', text: 'once' })
  socket?.frame(envelope(payload, 'env-a'))
  socket?.frame(envelope(payload, 'env-b'))
  await fixture.nextInput()
  await settle()
  assert.deepEqual(fixture.inputs, ['once'])
})

test('runtime: an in-flight send finishes in the old window while later sends go to the new one', async (t) => {
  const releases: Array<() => void> = []
  const send: SendAction = (_params, index) => (index === 1 ? new Promise<void>((resolve) => releases.push(resolve)) : Promise.resolve())
  const fixture = await startFixture(t, { apiOptions: { send } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  const pending = fixture.runtime.send(textBubble('a'.repeat(3900) + 'b'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(fixture.state.sends.map((send) => send.channel), ['D100DM'])
  socket?.frame(envelope(dm({ text: '/set-window-here', channel: 'D200DM' })))
  assert.deepEqual(fixture.state.sends.map((send) => send.channel), ['D100DM', 'D200DM'], 'the receipt went to the new window')
  releases[0]?.()
  await fixture.clock.advance(1_000)
  assert.equal(await pending, true)
  assert.deepEqual(
    fixture.state.sends.map((send) => [send.channel, send.text.length]),
    [['D100DM', 3900], ['D200DM', 12], ['D100DM', 1]],
    'the remaining chunk still went to the old window'
  )
  assert.equal(await fixture.runtime.send(textBubble('after')), true)
  assert.equal(fixture.state.sends.at(-1)?.channel, 'D200DM')
})

test('runtime: the receipt never calls input', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: '/set-window-here' })))
  assert.equal(fixture.state.sends.length, 1)
  await settle()
  assert.deepEqual(fixture.inputs, [])
})

// ---------------------------------------------------------------------------
// Inbound media (docs/design/slack.md §11.3, §11.4)

test('runtime media: a DM image is downloaded whole, with its media type and name, and pins the window', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file()] } })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[PNG]])
  assert.deepEqual(fixture.state.downloads, [PNG_DOWNLOAD_URL], 'url_private_download is preferred')
  assert.deepEqual(fixture.stageCalls, [], 'an image is never staged')
  assert.equal(await fixture.runtime.send(textBubble('reply')), true, 'a pure image is a valid input: the window is pinned')
  assert.equal(fixture.state.sends[0]?.channel, 'D100DM')
})

test('runtime media: text comes first, the files follow in event order', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({
    text: 'look',
    event: {
      files: [
        file({ id: 'F1', name: 'a.png' }),
        file({ id: 'F2', name: 'b.png', url_private_download: undefined }),
        file({ id: 'F3', name: 'c.pdf', mimetype: 'application/pdf', filetype: 'pdf' }),
        file({ id: 'F4', name: 'd.txt', mimetype: 'text/plain', mode: 'snippet' }),
      ],
    },
  })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[
    { type: 'text', text: 'look' },
    PNG,
    { type: 'image', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', name: 'b.png' },
    { type: 'file', path: '/fake/inbound/1-c.pdf', name: 'c.pdf' },
    { type: 'file', path: '/fake/inbound/2-d.txt', name: 'd.txt' },
  ]])
  // Without url_private_download the plain url_private is used.
  assert.deepEqual(fixture.state.downloads, [PNG_DOWNLOAD_URL, 'https://files.slack.com/files-pri/T1-F1/a.png', PNG_DOWNLOAD_URL, PNG_DOWNLOAD_URL])
  assert.deepEqual(fixture.stageCalls.map((call) => call.name), ['c.pdf', 'd.txt'])
})

test('runtime media: an app_mention with files loses the bot mention and keeps the files', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> what is this <@${OTHER_USER_ID}>`, event: { files: [file()] } })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: 'what is this <@U200BOB>' }, PNG]])
})

test('runtime media: a file is streamed into stage as it arrives; input waits for it', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file({ id: 'F2', name: 'a.pdf', mimetype: 'application/pdf', filetype: 'pdf' })] } })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'file', path: '/fake/inbound/1-a.pdf', name: 'a.pdf' }]])
  const [call] = fixture.stageCalls
  assert.equal(call?.name, 'a.pdf')
  assert.deepEqual(Buffer.concat(call?.chunks ?? []), Buffer.from([1, 2, 3]), 'the stream was handed over, chunk by chunk')
  assert.equal(call?.chunks.length, 2, 'the download stream is handed to stage chunk by chunk')
})

test('runtime media: input is called only after stage has resolved', async (t) => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chunks: number[] = []
  const fixture = await ready(t, {
    stage: async (name, data) => {
      for await (const chunk of data) chunks.push(...chunk)
      await gate
      return `/fake/inbound/1-${name}`
    },
  })
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file({ mimetype: 'application/pdf', filetype: 'pdf' })] } })))
  await settle()
  assert.deepEqual(chunks, [1, 2, 3], 'the download ran')
  assert.deepEqual(fixture.bubbles, [], 'but input still waits for stage')
  release?.()
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'file', path: '/fake/inbound/1-a.png', name: 'a.png' }]])
})

test('runtime media: voice and video become a line of text and are never downloaded', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'listen', ts: '1', event: { files: [file({ id: 'F1', name: 'c.ogg', mimetype: 'audio/ogg', filetype: 'ogg' })] } })))
  socket?.frame(envelope(dm({ text: null, ts: '2', event: { files: [file({ id: 'F2', name: 'v.mp4', mimetype: 'video/mp4', filetype: 'mp4' })] } })))
  socket?.frame(envelope(dm({ text: null, ts: '3', event: { files: [file({ id: 'F3', name: 'w.mov', mimetype: 'video/quicktime' }), file()] } })))
  await Promise.all([fixture.nextInput(), fixture.nextInput(), fixture.nextInput()])
  assert.deepEqual(fixture.bubbles, [
    [{ type: 'text', text: 'listen\n[语音]' }],
    [{ type: 'text', text: '[视频]' }],
    [{ type: 'text', text: '[视频]' }, PNG],
  ])
  assert.deepEqual(fixture.state.downloads, [PNG_DOWNLOAD_URL])
  assert.deepEqual(fixture.stageCalls, [])
  assert.equal(await fixture.runtime.send(textBubble('reply')), true, 'a pure voice message is input and pins the window')
})

test('runtime media: an external file or one without an address becomes a placeholder and is never requested', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({
    text: 'see attached',
    event: { files: [
      file({ id: 'F1', name: 'x.pdf', mimetype: 'application/pdf', mode: 'external', is_external: true, filetype: 'remote', url_private: 'https://evil.example/x.pdf' }),
      file({ id: 'F2', name: 'y.pdf', mimetype: 'application/pdf', url_private: undefined, url_private_download: undefined }),
      file({ id: 'F3', name: 'no-url.png' }),
    ] },
  })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[
    { type: 'text', text: 'see attached\n[文件 x.pdf: 平台不支持下载]\n[文件 y.pdf: 平台不支持下载]' },
    { type: 'image', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', name: 'no-url.png' },
  ]])
  assert.deepEqual(fixture.state.downloads, [PNG_DOWNLOAD_URL], 'only the file with a Slack address was requested')
  assert.ok(fixture.logger.warns().some((line) => /inbound file download failed \(the file has no downloadable url\)/.test(line)), fixture.logger.warns().join('\n'))
})

test('runtime media: a failed download leaves a placeholder with the reason in the log only', async (t) => {
  const cases: Array<{ script: () => Promise<Response>; hint: RegExp; what: string }> = [
    { script: () => Promise.resolve(new Response('nope', { status: 500 })), hint: /HTTP 500/, what: 'a non-2xx' },
    { script: () => Promise.reject(new SlackApiError('unsafe_file_url', 'slack download url is not under https://files.slack.com/files-pri/')), hint: /not under https:\/\/files\.slack\.com/, what: 'a refused url' },
    { script: () => Promise.reject(new SlackApiError('network', 'slack download network request failed')), hint: /network/, what: 'a network error' },
    { script: () => Promise.resolve(new Response(null, { status: 200 })), hint: /no body/, what: 'an empty body' },
  ]
  for (const { script, hint, what } of cases) {
    const fixture = await ready(t, { apiOptions: { download: () => script() } })
    fixture.sockets[0]?.frame(envelope(dm({ text: '看这个', event: { files: [file()] } })))
    await fixture.nextInput()
    assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: `看这个\n${PLACEHOLDER_IMAGE}` }]], what)
    const warns = fixture.logger.warns().join('\n')
    assert.ok(hint.test(warns), `${what}: ${warns}`)
    assert.ok(!warns.includes(BOT_TOKEN) && !warns.includes(PNG_DOWNLOAD_URL), 'neither the token nor the url is logged')
    assert.equal(await fixture.runtime.send(textBubble('reply')), true, 'the message was still accepted and pinned the window')
  }
})

test('runtime media: a file whose staging fails becomes a placeholder', async (t) => {
  const fixture = await ready(t, { stage: async () => Promise.reject(new Error('disk full')) })
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file({ name: 'a.pdf', mimetype: 'application/pdf', filetype: 'pdf' })] } })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: '[文件 a.pdf: 平台不支持下载]' }]])
  assert.ok(fixture.logger.warns().some((line) => /inbound file download failed \(disk full\)/.test(line)))
})

test('runtime media: a pure image that cannot be fetched is still one input, as a placeholder', async (t) => {
  const fixture = await ready(t, { apiOptions: { download: () => Promise.reject(new Error('boom')) } })
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file()] } })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: PLACEHOLDER_IMAGE }]])
  assert.equal(await fixture.runtime.send(textBubble('reply')), true)
})

test('runtime media: one bad file does not affect the others', async (t) => {
  const download: DownloadAction = (_url, call) => (call === 2
    ? Promise.resolve(new Response('', { status: 403 }))
    : Promise.resolve(byteResponse(new Uint8Array([call]))))
  const fixture = await ready(t, { apiOptions: { download } })
  fixture.sockets[0]?.frame(envelope(dm({
    text: null,
    event: { files: [file({ id: 'F1', name: 'a.png' }), file({ id: 'F2', name: 'b.png' }), file({ id: 'F3', name: 'c.png' }), file({ id: 'F4', name: 'd.png' })] },
  })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[
    { type: 'image', data: new Uint8Array([1]), mediaType: 'image/png', name: 'a.png' },
    { type: 'text', text: PLACEHOLDER_IMAGE },
    { type: 'image', data: new Uint8Array([3]), mediaType: 'image/png', name: 'c.png' },
    { type: 'image', data: new Uint8Array([4]), mediaType: 'image/png', name: 'd.png' },
  ]])
  assert.deepEqual(fixture.state.downloads.length, 4)
})

test('runtime media: a download that never completes is abandoned at its timeout and becomes a placeholder', async (t) => {
  const signals: AbortSignal[] = []
  const fixture = await ready(t, {
    downloadTimeoutMs: 20,
    apiOptions: { download: (_url, _call, signal) => {
      signals.push(signal)
      return hangUntilAbortedResponse(signal)
    } },
  })
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file()] } })))
  await fixture.nextInput()
  assert.deepEqual(fixture.bubbles, [[{ type: 'text', text: PLACEHOLDER_IMAGE }]])
  assert.equal(signals[0]?.aborted, true)
  assert.ok(fixture.logger.warns().some((line) => /inbound image download failed \(slack download request aborted\)/.test(line)))
})

test('runtime media: a slow download does not let a later message overtake it', async (t) => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const download: DownloadAction = (_url, call) => (call === 1 ? gate.then(() => byteResponse(new Uint8Array([9]))) : Promise.resolve(byteResponse(new Uint8Array([8]))))
  const fixture = await ready(t, { apiOptions: { download } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', ts: '1', event: { files: [file()] } })))
  socket?.frame(envelope(dm({ text: 'second', ts: '2' })))
  socket?.frame(envelope(dm({ text: null, ts: '3', event: { files: [file({ id: 'F2', name: 'b.png' })] } })))
  await settle()
  assert.deepEqual(fixture.bubbles, [], 'the second message waits for the first download')
  release?.()
  await Promise.all([fixture.nextInput(), fixture.nextInput(), fixture.nextInput()])
  assert.deepEqual(fixture.bubbles.map((bubble) => bubble[0]), [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }, { type: 'image', data: new Uint8Array([8]), mediaType: 'image/png', name: 'b.png' }])
})

test('runtime media: messages that are filtered out download nothing', async (t) => {
  const fixture = await ready(t, { config: { allowedUsers: [USER_ID] } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ user: OTHER_USER_ID, text: null, event: { files: [file()] } }))) // not in allowedUsers
  socket?.frame(envelope(dm({ user: BOT_USER_ID, text: null, event: { files: [file()] } }))) // the bot itself
  socket?.frame(envelope(dm({ text: null, event: { files: [file()] } }))) // pins D100DM
  await fixture.nextInput()
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> see`, event: { files: [file()] } }))) // another window
  socket?.frame(envelope(dm({ text: '/set-window-here', channel: 'D400DM', event: { files: [file()] } }))) // the command: no download, re-pins
  socket?.frame(envelope(dm({ text: null, event: { files: [file()] } }))) // the old window, no longer pinned
  await settle()
  assert.deepEqual(fixture.state.downloads, [PNG_DOWNLOAD_URL], 'only the message that pinned the window downloaded')
  assert.equal(fixture.state.sends.length, 1, 'only the receipt for the command')
  socket?.frame(envelope(dm({ text: null, channel: 'D400DM', event: { files: [file()] } }))) // the new window
  await fixture.nextInput()
  assert.deepEqual(fixture.state.downloads, [PNG_DOWNLOAD_URL, PNG_DOWNLOAD_URL], 'the new window is served')
})

test('runtime media: stop aborts the download in flight; nothing reaches input and nothing is logged', async (t) => {
  const signals: AbortSignal[] = []
  const fixture = await startFixture(t, { apiOptions: { download: (_url, _call, signal) => {
    signals.push(signal)
    return hangUntilAbortedResponse(signal)
  } } })
  fixture.sockets[0]?.frame(envelope(dm({ text: null, event: { files: [file()] } })))
  await settle()
  assert.equal(signals.length, 1)
  await fixture.runtime.stop()
  assert.equal(signals[0]?.aborted, true)
  await settle()
  assert.deepEqual(fixture.bubbles, [])
  assert.deepEqual(fixture.logger.warns(), [])
})
