import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatServer } from '../app/chat-server/src/server.mjs'
import {
  PlainClient,
  login,
  makeUser,
  register,
  silentLogger,
  startTestServer,
} from './helpers.mjs'

function assertNoSecrets(value) {
  const text = JSON.stringify(value)
  assert.equal(text.includes('"salt"'), false)
  assert.equal(text.includes('"hash"'), false)
}

test('auth: register/login/resume/me, duplicate and wrong password', async (t) => {
  const { server } = await startTestServer(t)
  const alice = await new PlainClient(server.port).connect()
  t.after(() => alice.close())

  const registered = await register(alice, 'alice', '爱丽丝', 'pass1234')
  assert.equal(registered.account.username, 'alice')
  assert.ok(registered.token)
  assertNoSecrets(registered)
  assert.equal((await alice.request('auth.me')).account.username, 'alice')

  const duplicate = await new PlainClient(server.port).connect()
  t.after(() => duplicate.close())
  await assert.rejects(
    register(duplicate, 'alice', '另一个', 'pass1234'),
    (error) => error.code === 'USERNAME_TAKEN',
  )
  const wrong = await new PlainClient(server.port).connect()
  t.after(() => wrong.close())
  await assert.rejects(
    login(wrong, 'alice', 'wrong'),
    (error) => error.code === 'CREDENTIALS',
  )
  const invalid = await new PlainClient(server.port).connect()
  t.after(() => invalid.close())
  await assert.rejects(
    register(invalid, 'Al', 'x', 'pass1234'),
    (error) => error.code === 'USERNAME_INVALID',
  )

  const resumed = await new PlainClient(server.port).connect()
  t.after(() => resumed.close())
  const result = await resumed.request('auth.resume', { token: registered.token })
  assert.equal(result.account.username, 'alice')
  assertNoSecrets(result)
})

test('groups: create/join/invite/open/members and membership rules', async (t) => {
  const { server } = await startTestServer(t)
  const alice = await makeUser(server.port, 'alice', '爱丽丝')
  const bob = await makeUser(server.port, 'bob', '鲍勃')
  const carol = await makeUser(server.port, 'carol', '卡罗')
  const dave = await makeUser(server.port, 'dave', '戴夫')
  t.after(() => {
    alice.client.close()
    bob.client.close()
    carol.client.close()
    dave.client.close()
  })

  await assert.rejects(
    alice.client.request('groups.create', { name: '' }),
    (error) => error.code === 'GROUP_NAME_INVALID',
  )
  const { group } = await alice.client.request('groups.create', { name: '研发' })
  assert.equal(group.memberCount, 1)
  assertNoSecrets(group)

  await assert.rejects(
    alice.client.request('messages.send', { groupId: group.id, text: 'hi' }),
    (error) => error.code === 'GROUP_MIN_MEMBERS',
  )

  await bob.client.request('groups.join', { groupId: group.id })
  const bobList = await bob.client.request('groups.list')
  assert.equal(bobList.groups.find((item) => item.id === group.id).joined, true)

  await assert.rejects(
    carol.client.request('groups.open', { groupId: group.id }),
    (error) => error.code === 'NOT_MEMBER',
  )
  await alice.client.request('groups.invite', { groupId: group.id, username: 'carol' })
  await assert.rejects(
    alice.client.request('groups.invite', { groupId: group.id, username: 'carol' }),
    (error) => error.code === 'BAD_REQUEST',
  )
  await assert.rejects(
    alice.client.request('groups.invite', { groupId: group.id, username: 'nobody' }),
    (error) => error.code === 'NOT_FOUND',
  )

  const opened = await carol.client.request('groups.open', { groupId: group.id, limit: 999 })
  assert.equal(opened.members.length, 3)
  assert.equal(opened.messages.length, 0)
  assertNoSecrets(opened)

  await assert.rejects(
    dave.client.request('groups.open', { groupId: group.id }),
    (error) => error.code === 'NOT_MEMBER',
  )
  await assert.rejects(
    dave.client.request('groups.join', { groupId: 'missing' }),
    (error) => error.code === 'NOT_FOUND',
  )
})

test('messages: mentions, replies, events, mentionNames and validation', async (t) => {
  const { server } = await startTestServer(t)
  const alice = await makeUser(server.port, 'alice', '爱丽丝')
  const bob = await makeUser(server.port, 'bob', '鲍勃')
  t.after(() => {
    alice.client.close()
    bob.client.close()
  })
  const { group } = await alice.client.request('groups.create', { name: '研发' })
  await bob.client.request('groups.join', { groupId: group.id })

  const first = await alice.client.request('messages.send', {
    groupId: group.id,
    text: 'hello @bob',
  })
  assert.deepEqual(first.message.mentions, [bob.account.id])
  assert.equal(first.message.senderUsername, 'alice')
  assertNoSecrets(first)

  const event = await bob.client.nextEvent('message.new')
  assert.equal(event.message.id, first.message.id)
  const senderEvent = await alice.client.nextEvent('message.new')
  assert.equal(senderEvent.message.id, first.message.id)

  const reply = await bob.client.request('messages.send', {
    groupId: group.id,
    text: '@alice 收到',
    replyTo: first.message.id,
  })
  assert.deepEqual(reply.message.replyTo, {
    id: first.message.id,
    senderId: alice.account.id,
    text: 'hello @bob',
  })
  assert.deepEqual(reply.message.mentions, [alice.account.id])

  const names = await bob.client.request('messages.mentionNames', {
    groupId: group.id,
    text: '@alice @carol @alice',
  })
  assert.deepEqual(names.names, ['alice', 'carol'])

  await assert.rejects(
    bob.client.request('messages.send', { groupId: group.id, text: '   ' }),
    (error) => error.code === 'TEXT_INVALID',
  )
  await assert.rejects(
    bob.client.request('messages.send', { groupId: group.id, text: 'x'.repeat(4001) }),
    (error) => error.code === 'TEXT_INVALID',
  )
  await assert.rejects(
    bob.client.request('messages.send', {
      groupId: group.id,
      text: 'reply',
      replyTo: 'missing',
    }),
    (error) => error.code === 'REPLY_INVALID',
  )
})

test('direct messages: peer perspective, third-party rejection and events', async (t) => {
  const { server } = await startTestServer(t)
  const alice = await makeUser(server.port, 'alice', '爱丽丝')
  const bob = await makeUser(server.port, 'bob', '鲍勃')
  const carol = await makeUser(server.port, 'carol', '卡罗')
  t.after(() => {
    alice.client.close()
    bob.client.close()
    carol.client.close()
  })

  const opened = await alice.client.request('dm.open', { username: 'bob' })
  assert.equal(opened.conversation.peer.username, 'bob')
  assertNoSecrets(opened)

  const sent = await alice.client.request('dm.send', {
    conversationId: opened.conversation.id,
    text: 'hi bob',
  })
  assert.equal(sent.message.recipientId, bob.account.id)
  assertNoSecrets(sent)

  const aliceEvent = await alice.client.nextEvent('dm.message')
  const bobEvent = await bob.client.nextEvent('dm.message')
  assert.equal(aliceEvent.conversation.peer.username, 'bob')
  assert.equal(bobEvent.conversation.peer.username, 'alice')
  assertNoSecrets(aliceEvent)
  assertNoSecrets(bobEvent)

  await assert.rejects(
    carol.client.request('dm.open', { conversationId: opened.conversation.id }),
    (error) => error.code === 'NOT_MEMBER',
  )
  await assert.rejects(
    alice.client.request('dm.send', { username: 'alice', text: 'self' }),
    (error) => error.code === 'BAD_REQUEST',
  )
  await assert.rejects(
    alice.client.request('dm.open', { username: 'nobody' }),
    (error) => error.code === 'NOT_FOUND',
  )
  const list = await bob.client.request('dm.list')
  assert.equal(list.conversations[0].peer.username, 'alice')
})

test('replyTo is validated against the whole conversation, not the last 200 messages', async (t) => {
  const { server } = await startTestServer(t)
  const alice = await makeUser(server.port, 'alice', '爱丽丝')
  const bob = await makeUser(server.port, 'bob', '鲍勃')
  t.after(() => {
    alice.client.close()
    bob.client.close()
  })
  const { group } = await alice.client.request('groups.create', { name: '研发' })
  await bob.client.request('groups.join', { groupId: group.id })

  const first = await alice.client.request('messages.send', { groupId: group.id, text: 'first' })
  for (let i = 0; i < 205; i += 1) {
    await alice.client.request('messages.send', { groupId: group.id, text: `message ${i}` })
  }
  const replied = await alice.client.request('messages.send', {
    groupId: group.id,
    text: 'still a reply',
    replyTo: first.message.id,
  })
  assert.equal(replied.message.replyTo.id, first.message.id)

  const opened = await bob.client.request('groups.open', { groupId: group.id, limit: 999 })
  assert.equal(opened.messages.length, 200)
})

test('persistence survives a server restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-imi-fake-tui-restart-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const logger = silentLogger()

  const first = await createChatServer({ port: 0, dataDir, logger })
  t.after(() => first.stop())
  const alice = await new PlainClient(first.port).connect()
  const bob = await new PlainClient(first.port).connect()
  const registration = await register(alice, 'alice', '爱丽丝', 'pass1234')
  await register(bob, 'bob', '鲍勃', 'pass1234')
  const { group } = await alice.request('groups.create', { name: '研发' })
  await bob.request('groups.join', { groupId: group.id })
  await alice.request('messages.send', { groupId: group.id, text: 'persisted' })
  alice.close()
  bob.close()
  await first.stop()

  const second = await createChatServer({ port: 0, dataDir, logger })
  t.after(() => second.stop())
  const again = await new PlainClient(second.port).connect()
  t.after(() => again.close())
  const logged = await login(again, 'alice', 'pass1234')
  assert.equal(logged.account.id, registration.account.id)
  const opened = await again.request('groups.open', { groupId: group.id })
  assert.equal(opened.messages.length, 1)
  assert.equal(opened.messages[0].text, 'persisted')
})

test('undocumented requests are rejected with BAD_REQUEST', async (t) => {
  const { server } = await startTestServer(t)
  const user = await makeUser(server.port, 'alice', '爱丽丝')
  t.after(() => user.client.close())
  await assert.rejects(
    user.client.request('ping'),
    (error) => error.code === 'BAD_REQUEST',
  )
  await assert.rejects(
    user.client.request('server.info'),
    (error) => error.code === 'BAD_REQUEST',
  )
})
