import assert from 'node:assert/strict'
import test from 'node:test'

import { BOT_ID, OTHER_USER_ID, USER_ID, dmChannel, dmMessage, guildMessage, makeFixture, replyMessage, settle, startFixture } from './helpers.js'

const MENTION = `<@${BOT_ID}>`

test('a DM reaches input as one call, in arrival order, and pins its channel', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', content: 'first' }))
  fixture.gateway.message(dmMessage({ id: '2', content: 'second\nline' }))
  assert.deepEqual(fixture.inputs, ['first', 'second\nline'])
  assert.deepEqual(fixture.logger.infos().filter((line) => line.includes('accepted')), [
    '[dsh-imi:backend:discord] accepted DM message from user 100000000000000002',
    '[dsh-imi:backend:discord] accepted DM message from user 100000000000000002',
  ])
  await fixture.runtime.send('reply')
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.channelId), [dmChannel()])
})

test('guild messages reach input only when the bot is mentioned; the mention is stripped', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', content: `${MENTION} hi <@${OTHER_USER_ID}>` }))
  fixture.gateway.message(guildMessage({ id: '2', content: 'no mention', mentions: [] }))
  fixture.gateway.message(guildMessage({ id: '3', content: MENTION }))
  assert.deepEqual(fixture.inputs, ['hi <@100000000000000003>'])
})

test('messages from the bot itself, other bots, webhooks and other types are ignored', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', userId: BOT_ID }))
  fixture.gateway.message(dmMessage({ id: '2', message: { author: { id: '5', bot: true } } }))
  fixture.gateway.message(dmMessage({ id: '3', message: { webhook_id: '9' } }))
  fixture.gateway.message(dmMessage({ id: '4', message: { type: 7 } }))
  fixture.gateway.message(dmMessage({ id: '5', content: '', message: { attachments: [{ url: 'x' }] } }))
  assert.deepEqual(fixture.inputs, [])
})

test('messages before READY have no bot id yet and are ignored', async (t) => {
  const fixture = makeFixture()
  await fixture.runtime.start()
  t.after(() => fixture.runtime.stop())
  fixture.gateway.message(dmMessage({ id: '1' }))
  assert.deepEqual(fixture.inputs, [])
  fixture.gateway.ready()
  fixture.gateway.message(dmMessage({ id: '2' }))
  assert.deepEqual(fixture.inputs, ['hello'])
})

test('allowedUsers: an empty list allows everyone; a non-empty list rejects others with a warning', async (t) => {
  const open = await startFixture(t)
  open.gateway.message(dmMessage({ id: '1', userId: '777' }))
  assert.deepEqual(open.inputs, ['hello'])

  const restricted = await startFixture(t, { config: { allowedUsers: [USER_ID] } })
  restricted.gateway.message(dmMessage({ id: '1', userId: '777', content: 'let me in' }))
  assert.deepEqual(restricted.inputs, [])
  assert.match(restricted.logger.warns().join('\n'), /ignored message from user 777: not in allowedUsers/)
  restricted.gateway.message(dmMessage({ id: '2' }))
  assert.deepEqual(restricted.inputs, ['hello'])
})

test('a reply carries a "> " quote block before the body', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(replyMessage({ quoted: 'earlier\nlines', content: 'now' }))
  assert.deepEqual(fixture.inputs, ['> earlier\n> lines\nnow'])
})

test('once pinned, messages from other channels are ignored silently; /set-window-here re-pins anywhere', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-alice', userId: 'alice', content: 'from alice' }))
  assert.deepEqual(fixture.inputs, ['from alice'])
  fixture.logger.entries.length = 0

  // Another DM and a guild channel are other windows: no input, no log.
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-bob', userId: 'bob', content: 'from bob' }))
  fixture.gateway.message(guildMessage({ id: '3', channelId: 'guild-1', userId: 'bob', content: `${MENTION} in a guild` }))
  assert.deepEqual(fixture.inputs, ['from alice'])
  assert.deepEqual(fixture.logger.entries, [])

  // The command is intercepted before the window filter and pins the new channel.
  fixture.gateway.message(dmMessage({ id: '4', channelId: 'dm-bob', userId: 'bob', content: '/set-window-here' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['from alice'], 'the command never reaches input')
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => [call.channelId, call.content]), [['dm-bob', '[窗口] 已固定在此处。']])

  fixture.gateway.message(dmMessage({ id: '5', channelId: 'dm-bob', userId: 'bob', content: 'now here' }))
  assert.deepEqual(fixture.inputs, ['from alice', 'now here'])
  fixture.gateway.message(dmMessage({ id: '6', channelId: 'dm-alice', userId: 'alice', content: 'old window' }))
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
  assert.deepEqual(fixture.inputs, ['/set-window-here now', '/set-window-here\nextra'])

  // A reply whose body is the command is still the command (it re-pins to its own channel).
  fixture.gateway.message(replyMessage({ id: '4', channelId: 'dm-r', content: '/set-window-here', quoted: 'q' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['/set-window-here now', '/set-window-here\nextra'])
  assert.equal(fixture.api.state.sendCalls.at(-1)?.channelId, 'dm-r')

  // A user-typed quote line is body, not a command.
  fixture.gateway.message(dmMessage({ id: '5', channelId: 'dm-r', content: '> /set-window-here' }))
  assert.equal(fixture.inputs.at(-1), '> /set-window-here')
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
  assert.deepEqual(fixture.inputs, ['after'])
})

test('a duplicate MESSAGE_CREATE is processed once', async (t) => {
  const fixture = await startFixture(t)
  const message = dmMessage({ id: '1', content: 'once' })
  fixture.gateway.message(message)
  fixture.gateway.message(message)
  assert.deepEqual(fixture.inputs, ['once'])
})

test('the first valid message pins its channel even when a rejected message arrived earlier', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', channelId: 'guild-noise', content: 'no mention', mentions: [] }))
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-real', content: 'real' }))
  await fixture.runtime.send('out')
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.channelId), ['dm-real'])
})

test('input is called synchronously, before any await: a synchronous reply finds the pin', async (t) => {
  const fixture = await startFixture(t, {
    input: (text) => {
      if (text === 'ping') void fixture.runtime.send('pong')
    },
  })
  fixture.gateway.message(dmMessage({ id: '1', content: 'ping' }))
  await settle()
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['pong'])
})
