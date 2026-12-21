// L2 acceptance: first input/session creation, core command replies and gates.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { FakeAgent, WindowHost, WindowHostOptions } from '../helpers/acceptance-host.js'
import { assistantMessage, textStream } from '../helpers/acceptance-events.js'
import { assertBodyContains, assertFooter } from '../helpers/acceptance-asserts.js'
import {
  COMPACT_NO_SESSION_TEXT,
  INTERVAL_USAGE_TEXT,
  MODEL_RUNNING_TEXT,
  NEW_RUNNING_TEXT,
  NO_SESSIONS_TEXT,
  NO_SKILLS_TEXT,
  SHOW_THINKING_USAGE,
  helpText,
} from '../helpers/golden-texts.js'
import { textOf } from '../input-helpers.js'

async function host(options?: WindowHostOptions): Promise<WindowHost> {
  return createWindowHost(options)
}

async function completeTurn(
  h: WindowHost,
  { text = 'hi', reply = 'hello', turn, step = 1 }: { text?: string; reply?: string; turn?: number; step?: number } = {},
): Promise<FakeAgent> {
  const agent = h.agent
  assert.ok(agent)
  const actualTurn = turn ?? agent.turnSeq
  const messages = h.claimNext(agent, { turn: actualTurn })
  h.step(agent, { turn: actualTurn, step })
  for (const message of messages) h.showMessage(agent, message)
  h.assistant(agent, assistantMessage({
    turn: actualTurn,
    step,
    text: reply,
    time: h.clock.now() + 100,
    stream: textStream([{ at: h.clock.now() + 50, text: reply }]),
    usage: { outputTokens: 2 },
  }))
  await h.advance((h.config.toolSettleDelayMs ?? 500))
  h.finishTurn(agent, 'completed')
  await h.settle()
  return agent
}

test('first normal message creates a session and followup; no user start bubble', async () => {
  const h = await host({ config: { toolSettleDelayMs: 500 } })
  try {
    await h.inputText('hello')
    assert.notEqual(h.agent, null)
    assert.ok(h.agent)
    assert.equal(h.agent.status, 'running')
    assert.equal(h.agent.followupCalls.length, 1)
    assert.equal(textOf(h.agent.followupCalls[0].content), 'hello')
    assert.deepEqual(h.texts, [])

    await completeTurn(h, { reply: 'hi', turn: h.agent.turnSeq })
    assert.equal(h.texts.length, 2)
    assertBodyContains(h.texts[0], ['hi'])
    assertFooter(h.texts[0], { status: 'running' })
    assert.equal(h.texts[1], '[状态变更] idle')
  } finally {
    await h.close()
  }
})

test('/help works without a session and does not create one', async () => {
  const h = await host()
  try {
    await h.inputText('/help')
    assert.equal(h.agent, null)
    assert.deepEqual(h.texts, [helpText()])
  } finally {
    await h.close()
  }
})

test('/status without a session shows session:none + next cwd', async () => {
  const h = await host()
  try {
    await h.inputText('/status')
    assert.deepEqual(h.texts, [
      `session: none\nnext: 下一条会创建会话的输入将在 ${h.dirs.startCwd} 新建会话。`,
    ])
  } finally {
    await h.close()
  }
})

test('/status with a session shows the fixed seven lines', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi' })
    const id = h.agent.session.header.id
    await h.inputText('/status')
    const expected = [
      `session: ${id}`,
      `cwd: ${h.agent.session.header.cwd}`,
      'model: deepseek-official/deepseek-flash',
      'effort: high',
      'permission: workspace-write',
      'status: idle',
      'ctx: --/-- (--%)',
    ].join('\n')
    assert.deepEqual(h.texts.slice(-1), [expected])
  } finally {
    await h.close()
  }
})

test('/new while running is rejected without stopping the turn', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    const id = h.agent.session.header.id
    await h.inputText('/new')
    assert.deepEqual(h.texts, [NEW_RUNNING_TEXT])
    assert.equal(h.services.disposeCalls.length, 0)
    assert.equal(h.agent.session.header.id, id)
  } finally {
    await h.close()
  }
})

test('/new creates a missing directory and disposes the old session', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi' })
    const id = h.agent.session.header.id
    const target = join(h.dirs.startCwd, 'created', 'nested')
    await h.inputText(`/new ${target}`)
    assert.deepEqual(h.texts.slice(-1), [`已准备新会话，下一条会创建会话的输入将在 ${target} 新建。`])
    assert.equal(h.agent, null)
    assert.ok(h.services.disposeCalls.includes(id))
    assert.equal(existsSync(target), true)
  } finally {
    await h.close()
  }
})

test('/new keeps the session when the target is a file', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi' })
    const id = h.agent.session.header.id
    const file = join(h.dirs.startCwd, 'not-a-dir')
    await writeFile(file, '')
    await h.inputText(`/new ${file}`)
    assert.deepEqual(h.texts.slice(-1), [`目录不存在：${file}`])
    assert.equal(h.agent.session.header.id, id)
  } finally {
    await h.close()
  }
})

test('/new succeeds, disposes the old session, and the next input uses the new cwd', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    const oldId = h.agent.session.header.id
    await completeTurn(h, { reply: 'hi' })
    const subdir = join(h.dirs.startCwd, 'project')
    await mkdir(subdir)

    await h.inputText(`/new ${subdir}`)
    assert.deepEqual(h.texts.slice(-1), [`已准备新会话，下一条会创建会话的输入将在 ${subdir} 新建。`])
    // `?? null` 只为避开 assert.equal 的 asserts 收窄（之后新建会话仍要读 h.agent）；值不变。
    assert.equal(h.agent ?? null, null)
    assert.ok(h.services.disposeCalls.includes(oldId))

    await h.inputText('next')
    assert.equal(h.agent.session.header.cwd, subdir)
  } finally {
    await h.close()
  }
})

test('/models lists the model catalog without creating a session', async () => {
  const h = await host()
  try {
    await h.inputText('/models')
    assert.deepEqual(h.texts, [[
      '可用模型：',
      '* deepseek-official/deepseek-flash — DeepSeek-V4.1-Flash',
      '  myds/deepseek-flash — DeepSeek-V4.1-Flash',
    ].join('\n')])
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})

test('/output-interval updates config and rejects bad arguments', async () => {
  const h = await host()
  try {
    await h.inputText('/output-interval 1.5')
    assert.deepEqual(h.texts, ['输出间隔：1.5s'])
    await h.inputText('/output-interval 1e3')
    assert.deepEqual(h.texts.slice(-1), [INTERVAL_USAGE_TEXT])
  } finally {
    await h.close()
  }
})

test('/show-* display and usage replies are user-visible and non-persistent', async () => {
  const h = await host()
  try {
    await h.inputText('/show-thinking on 5')
    assert.deepEqual(h.texts.slice(-1), ['思考：on，最多 5 行，每行 80 字符。'])
    await h.inputText('/show-thinking on 5 80')
    assert.deepEqual(h.texts.slice(-1), ['思考：on，最多 5 行，每行 80 字符。'])
    await h.inputText('/show-thinking bad')
    assert.deepEqual(h.texts.slice(-1), [SHOW_THINKING_USAGE])
    await h.inputText('/show-thinking on 5 0')
    assert.deepEqual(h.texts.slice(-1), [SHOW_THINKING_USAGE])
    await h.inputText('/show-tools')
    assert.deepEqual(h.texts.slice(-1), ['工具调用过滤：/.*/，命令行最多 1 行。'])
    await h.inputText('/show-compact-summary -1')
    assert.deepEqual(h.texts.slice(-1), ['压缩摘要：最多 -1 行。'])
  } finally {
    await h.close()
  }
})

test('/model is rejected while running and shows the current route when idle', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await h.inputText('/model x/y')
    assert.deepEqual(h.texts.slice(-1), [MODEL_RUNNING_TEXT])
    await completeTurn(h, { reply: 'hi' })
    await h.inputText('/model')
    assert.deepEqual(h.texts.slice(-1), ['model: deepseek-official/deepseek-flash'])
  } finally {
    await h.close()
  }
})

test('/effort and /permission show and update window facts', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await completeTurn(h, { reply: 'hi' })
    await h.inputText('/effort')
    assert.deepEqual(h.texts.slice(-1), ['effort: high'])
    await h.inputText('/effort low')
    assert.deepEqual(h.texts.slice(-1), ['effort: low'])
    await h.inputText('/permission')
    assert.deepEqual(h.texts.slice(-1), ['permission: workspace-write'])
    await h.inputText('/permission danger-full-access')
    assert.deepEqual(h.texts.slice(-1), ['permission: danger-full-access'])
  } finally {
    await h.close()
  }
})

test('/skills lists user-invocable skills and handles an empty list', async () => {
  const empty = await host()
  try {
    await empty.inputText('/skills')
    assert.deepEqual(empty.texts, [NO_SKILLS_TEXT])
  } finally {
    await empty.close()
  }

  const h = await host({
    skills: [
      { name: 'review', description: 'review code', invocation: { userInvocable: true } },
      { name: 'hidden', description: 'nope', invocation: { userInvocable: false } },
    ],
  })
  try {
    await h.inputText('/skills')
    assert.deepEqual(h.texts, [
      '可用 skills：\nreview — review code',
    ])
  } finally {
    await h.close()
  }
})

test('unknown slash is ordinary input (steer while running)', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/stop')
    assert.equal(h.agent.steerCalls.length, 1)
    assert.equal(h.texts.length, 0)
  } finally {
    await h.close()
  }
})

test('/goal creates a session when needed and shows host text', async () => {
  const h = await host()
  try {
    await h.inputText('/goal do it')
    assert.notEqual(h.agent, null)
    assert.deepEqual(h.texts, ['Goal set.'])
    assert.equal(h.services.executeCalls.at(-1)!.line, '/goal do it') // 非空：上一行已断言 /goal 命令被投递
  } finally {
    await h.close()
  }
})

test('/compact without a session has a fixed reply and does not create one', async () => {
  const h = await host()
  try {
    await h.inputText('/compact')
    assert.deepEqual(h.texts, [COMPACT_NO_SESSION_TEXT])
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})

test('/sessions uses the fixed empty-list reply', async () => {
  const h = await host()
  try {
    await h.inputText('/sessions')
    assert.deepEqual(h.texts, [NO_SESSIONS_TEXT])
  } finally {
    await h.close()
  }
})

test('running gate: representative allowed commands still reply while running', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    assert.equal(h.agent.status, 'running')

    const check = async (text: string, expectedStart: string) => {
      const before = h.texts.length
      await h.inputText(text)
      const fresh = h.texts.slice(before)
      assert.ok(fresh.length > 0, `no reply for ${text}`)
      assert.ok(fresh.at(-1)!.startsWith(expectedStart), `${text}: ${fresh.at(-1)}`) // 非空：上一行已断言
    }

    await check('/help', '可用命令：')
    await check('/status', 'session: ')
    await check('/sessions', '')
    await check('/effort low', 'effort: low')
    await check('/permission read-only', 'permission: read-only')
    await check('/show-tools', '工具调用过滤：')
    await check('/output-interval 1', '输出间隔：1s')
    await check('/skills', '没有可用的 skills。')
    await check('/goal now', 'Goal set.')
  } finally {
    await h.close()
  }
})

test('/new resolves a relative path against the window cwd and expands ~', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await completeTurn(h, { reply: 'hi' })
    await mkdir(join(h.dirs.startCwd, 'relative-dir'))
    await h.inputText('/new relative-dir')
    const cwd = join(h.dirs.startCwd, 'relative-dir')
    assert.deepEqual(h.texts.slice(-1), [`已准备新会话，下一条会创建会话的输入将在 ${cwd} 新建。`])

    const homeTarget = join(h.dirs.home, 'nope')
    await h.inputText('/new ~/nope')
    assert.deepEqual(h.texts.slice(-1), [`已准备新会话，下一条会创建会话的输入将在 ${homeTarget} 新建。`])
    assert.equal(existsSync(homeTarget), true)
  } finally {
    await h.close()
  }
})

// M4 等价性：/output-interval 回复在 FIFO flush 之后（聚合气泡先于命令回复）。
test('/output-interval reply comes after the pending FIFO flush bubble', async () => {
  const h = await host({ config: { outputIntervalSec: 2 } })
  try {
    await h.inputText('hello')
    const active = h.agent
    assert.ok(active)
    const [msg] = h.claimNext(active) // claim + visible：清除 user 零间隔
    h.step(active, { turn: active.turnSeq, step: 1 })
    h.showMessage(active, msg)
    h.assistant(active, assistantMessage({ turn: active.turnSeq, step: 1, text: 'first body', stream: textStream([{ at: 1000, text: 'first body' }]) }))
    await h.settle()
    await h.advance(500) // 首 A flush
    h.assistant(active, assistantMessage({ turn: active.turnSeq, step: 1, text: 'second body', stream: textStream([{ at: 2000, text: 'second body' }]) }))
    await h.settle()
    await h.advance(500) // 第二条 A 进 FIFO，interval timer 计时中（2s）
    assert.equal(h.machine.inspect().fifo.length, 1)

    const start = h.texts.length
    await h.inputText('/output-interval 0') // 切 0：命令 dispatch 栈内立即 flush
    // flush 的聚合气泡（正文+footer）先入 send actor；命令回复在其后。
    assert.equal(h.texts.length - start, 2)
    assert.ok(h.texts[start].includes('second body'))
    assert.equal(h.texts.at(-1), '输出间隔：0s')
    h.finishTurn(active, 'completed')
    await h.settle()
  } finally {
    await h.close()
  }
})
