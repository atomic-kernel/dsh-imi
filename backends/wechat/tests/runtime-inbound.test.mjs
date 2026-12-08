import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { parseBackendConfig } from '../src/config.mjs'
import { createRuntime } from '../src/runtime.mjs'
import {
  codedError,
  createFakeState,
  createScriptedApi,
  delay,
  makeTempDir,
  msgBatch,
  silentLogger,
  startHarness,
  textMessage,
  waitFor,
  writeCredentials,
} from './helpers.mjs'

test('inbound: sorts by seq, accepts text+voice, quotes, stores token and cursor', async (t) => {
  const ref = {
    message_item: { text_item: { text: '@bot 原来的问题' } },
  }
  const messages = [
    textMessage({
      message_id: 'm2',
      seq: 2,
      from_user_id: 'u1',
      context_token: 'ctx-2',
      item_list: [{ type: 3, voice_item: { text: '语音第二' } }],
    }),
    textMessage({
      message_id: 'm1',
      seq: 1,
      from_user_id: 'u1',
      context_token: 'ctx-1',
      item_list: [{
        type: 1,
        text_item: { text: '文字第一' },
        ref_msg: ref,
      }],
    }),
  ]
  const { runtime, scripted, state, core } = await startHarness(t, {
    batches: [msgBatch(messages, 'buf-1')],
  })

  await waitFor(() => core.length === 2)
  assert.deepEqual(core, ['> @bot 原来的问题\n文字第一', '语音第二'])
  assert.equal(scripted.updatesCalls[0].buf, '')
  assert.equal(scripted.updatesCalls[0].timeoutMs, 50)
  assert.equal(scripted.notifyStartCalls.length, 1)
  assert.equal(scripted.notifyStartCalls[0].token, 'tok-secret')
  assert.equal(scripted.notifyStartCalls[0].baseUrl, 'https://ilinkai.weixin.qq.com/')
  await assert.rejects(runtime.start(), /already started/)

  const sent = runtime.send('回复')
  assert.equal(await sent, true)
  assert.equal(scripted.sendCalls.length, 1)
  assert.equal(scripted.sendCalls[0].toUserId, 'u1')
  assert.equal(scripted.sendCalls[0].text, '回复')
  assert.equal(scripted.sendCalls[0].contextToken, 'ctx-2')

  await waitFor(() => state.saves.some((save) => save.getUpdatesBuf === 'buf-1'))
  const save = state.saves.find((entry) => entry.getUpdatesBuf === 'buf-1')
  assert.ok(save.seen.includes('m1'))
  assert.ok(save.seen.includes('m2'))
})

test('inbound: filters self/type-2/missing ids/attachments/empty/allowedUsers and dedupes', async (t) => {
  const valid = textMessage({ message_id: 'm-ok', from_user_id: 'u-ok', text: 'hi' })
  const noFrom = textMessage({ message_id: 'm-nofrom', from_user_id: 'u-ok' })
  delete noFrom.from_user_id
  const noId = textMessage({ message_id: 'm-noid', from_user_id: 'u-ok' })
  delete noId.message_id

  const messages = [
    valid,
    { ...valid }, // duplicate in the same batch
    textMessage({ message_id: 'm-type', from_user_id: 'u-ok', message_type: 2 }),
    textMessage({ message_id: 'm-bot', from_user_id: 'bot-1', text: 'self' }),
    noFrom,
    noId,
    textMessage({
      message_id: 'm-image',
      from_user_id: 'u-ok',
      item_list: [{ type: 2, image_item: { media: {} } }],
    }),
    textMessage({
      message_id: 'm-empty',
      from_user_id: 'u-ok',
      item_list: [{ type: 1, text_item: { text: '   ' } }],
    }),
    textMessage({ message_id: 'm-denied', from_user_id: 'u-bad', text: 'bad' }),
  ]

  const { state, core } = await startHarness(t, {
    allowedUsers: ['u-ok'],
    batches: [
      msgBatch(messages, 'buf-1'),
      msgBatch([/* duplicate arrives again in a later poll */ valid], 'buf-2'),
    ],
  })

  await waitFor(() => state.saves.some((save) => save.getUpdatesBuf === 'buf-2'))
  assert.deepEqual(core, ['hi'])
  assert.equal(state.saves.at(-1).getUpdatesBuf, 'buf-2')
})

test('inbound: output point and context token are set before core input runs', async (t) => {
  const dir = await makeTempDir(t)
  const tokenFile = join(dir, 'wechat.json')
  const stateFile = join(dir, 'state.json')
  await writeCredentials(tokenFile)
  const state = createFakeState()
  const scripted = createScriptedApi({
    batches: [msgBatch([textMessage({
      message_id: 'm1',
      from_user_id: 'u-9',
      text: 'go',
      context_token: 'ctx-9',
    })])],
  })
  const core = []
  let runtime = null
  const config = parseBackendConfig({
    tokenFile,
    stateFile,
    longPollTimeoutMs: 50,
    sendTimeoutMs: 500,
  })
  runtime = createRuntime({
    config,
    logger: silentLogger(),
    api: scripted.api,
    state,
    retryBaseMs: 5,
    notifyStopTimeoutMs: 50,
    sendInput(text) {
      core.push(text)
      void runtime.send('probe')
    },
  })
  t.after(async () => runtime.stop())
  await runtime.start()

  await waitFor(() => scripted.sendCalls.length === 1)
  assert.deepEqual(core, ['go'])
  assert.equal(scripted.sendCalls[0].toUserId, 'u-9')
  assert.equal(scripted.sendCalls[0].contextToken, 'ctx-9')
  assert.equal(core.length, 1, 'send must not call the core input handler')
})

test('inbound: -14 stops the poll loop and logs a re-login hint', async (t) => {
  const { scripted, logger, core } = await startHarness(t, {
    batches: [() => ({ ret: -14, msgs: [] })],
  })

  await waitFor(() => logger.entries.some((entry) => entry.level === 'error'
    && entry.args.join(' ').includes('stale')))
  assert.deepEqual(core, [])
  const calls = scripted.updatesCalls.length
  await delay(20)
  assert.equal(scripted.updatesCalls.length, calls, 'loop must stop after -14')
})

test('inbound: long-poll timeout is an empty poll; cursor persists and seen ids dedupe', async (t) => {
  const { scripted, state, core } = await startHarness(t, {
    initialState: { getUpdatesBuf: 'old-cursor', seen: ['seen-1'] },
    batches: [
      () => {
        throw codedError('TIMEOUT')
      },
      msgBatch([
        textMessage({ message_id: 'seen-1', text: 'must be ignored' }),
        textMessage({ message_id: 'm-new', text: 'new message' }),
      ], 'new-cursor'),
    ],
  })

  await waitFor(() => state.saves.some((save) => save.getUpdatesBuf === 'new-cursor'))
  assert.equal(scripted.updatesCalls[0].buf, 'old-cursor')
  assert.deepEqual(core, ['new message'])
  assert.ok(state.saves.at(-1).seen.includes('seen-1'))
  assert.ok(state.saves.at(-1).seen.includes('m-new'))
})

test('inbound: network errors back off and recover', async (t) => {
  const { logger, core } = await startHarness(t, {
    batches: [
      () => {
        throw codedError('NETWORK_ERROR')
      },
      msgBatch([textMessage({ message_id: 'm-recovered', text: 'recovered' })], 'b1'),
    ],
  })

  await waitFor(() => core.length === 1)
  assert.deepEqual(core, ['recovered'])
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('retrying')))
})

test('inbound: consecutive failures keep retrying at the cap', async (t) => {
  const { scripted, logger } = await startHarness(t, {
    maxConsecutiveFailures: 2,
    retryBaseMs: 5,
    retryMaxMs: 10,
    batches: [
      () => {
        throw codedError('NETWORK_ERROR')
      },
      () => {
        throw codedError('NETWORK_ERROR')
      },
      () => {
        throw codedError('NETWORK_ERROR')
      },
      () => {
        throw codedError('NETWORK_ERROR')
      },
    ],
  })

  await waitFor(() => scripted.updatesCalls.length >= 4)
  assert.ok(logger.entries.some((entry) => entry.level === 'error'
    && entry.args.join(' ').includes('retrying')))
  await delay(20)
  assert.ok(scripted.updatesCalls.length >= 4)
})

test('lifecycle: notifyStart/notifyStop failures only warn', async (t) => {
  const { runtime, logger } = await startHarness(t, {
    notifyStartHandler: async () => {
      throw codedError('NETWORK_ERROR')
    },
    notifyStopHandler: async () => {
      throw codedError('NETWORK_ERROR')
    },
  })

  await waitFor(() => logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('notifyStart failed')))
  await runtime.stop()
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('notifyStop failed')))
})
