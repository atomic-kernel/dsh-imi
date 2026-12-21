// L2 acceptance: /rewind、/fork、/trees、/tree 的用户可见行为（fake host
// services，真实 session/input/output 装配）。fake agents.create 尊重
// seed/meta/inheritedEventCount 合同，persistence.open 支持读回事件。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { FakeAgent, WindowHost, WindowHostOptions } from '../helpers/acceptance-host.js'
import { assistantMessage, textStream } from '../helpers/acceptance-events.js'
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

// 约定：`h.texts.at(-1)!` / `events.at(-1)!` 的非空由紧邻上一行的输入/回复断言保证（/trees、/sessions 必有回执）。
const NO_SESSION_TEXT = '请先发一条普通消息创建会话。'
const REWIND_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /rewind。'
const FORK_RUNNING_TEXT = '回合运行中，无法分叉会话。'
const TREE_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /tree。'
const TREES_USAGE = '用法：/trees | /trees abs <起> <止> | /trees <起> <止>'
const TREE_USAGE = '用法：/tree <行号>；用 /trees 查看树。'
const FIRST_MESSAGE_TEXT = '不能回退到第一条消息之前。'

test('no session: the family commands reply with the no-session text', async () => {
  const h = await host()
  try {
    for (const line of ['/rewind', '/fork', '/trees', '/tree 1']) {
      await h.inputText(line)
    }
    assert.deepEqual(h.texts, Array.from({ length: 4 }, () => NO_SESSION_TEXT))
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})

test('/rewind lists candidates newest first, then rewinds with receipt + edit bubble', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi', turn: 1 })
    await h.inputText('second message')
    await completeTurn(h, { reply: 'hi again', turn: 2 })

    await h.inputText('/rewind')
    // 根会话第一轮（hello）预过滤不列出
    assert.deepEqual(h.texts.slice(-1), ['可回退的消息：\n0. second message'])

    const oldId = h.agent.session.header.id
    await h.inputText('/rewind 0')
    const newId = h.agent.session.header.id
    assert.notEqual(newId, oldId)
    assert.deepEqual(h.texts.slice(-2), [
      `已回退到该消息之前。新会话 ${newId}；原会话保留，可用 /resume 切回。`,
      'second message',
    ])

    // 新分支的日志 = 旧 turn1 前缀 + 标记（inheritedEventCount = 前缀长）
    assert.equal(h.agent.session.header.parentSession, oldId)
    assert.equal(h.agent.session.inheritedEventCount, 5)
    assert.equal(h.agent.session.events.at(-1)!.type, 'session/end-seed')
    assert.ok(h.services.disposeCalls.includes(oldId))

    // 旧输出状态被 reset：新回合正常出块、无旧内容重放
    const before = h.texts.length
    await h.inputText('redone')
    await completeTurn(h, { reply: 'fresh reply', turn: 1 })
    assert.deepEqual(h.texts.slice(before), [
      'fresh reply\nctx --/-- (--%) · running · 40 tps · ttft 0.1s',
      '[状态变更] idle',
    ])
  } finally {
    await h.close()
  }
})

test('/rewind while running is refused; /rewind <bad>/<out-of-range> reply usage/not-found', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await h.inputText('/rewind')
    assert.equal(h.texts.at(-1), REWIND_RUNNING_TEXT)
    await h.inputText('/esc')
    await completeTurn(h, { reply: 'hi', turn: 1 })

    await h.inputText('/rewind x')
    await h.inputText('/rewind -1')
    await h.inputText('/rewind 5')
    assert.deepEqual(h.texts.slice(-3), [
      '用法：/rewind <序号>；用 /rewind 查看列表。',
      '用法：/rewind <序号>；用 /rewind 查看列表。',
      '没有找到该消息：5。',
    ])
  } finally {
    await h.close()
  }
})

test('/fork snapshots the session, disposes the copy handle and never switches', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi', turn: 1 })
    const id = h.agent.session.header.id

    await h.inputText('/fork')
    const forkText = h.texts.at(-1)!
    const copyId = /^已分叉（(.+?)）——仍在原会话中。切换：\/resume \1$/.exec(forkText)?.[1]
    assert.notEqual(copyId, undefined)
    assert.notEqual(copyId, id)

    assert.equal(h.agent.session.header.id, id)
    assert.ok(h.services.disposeCalls.includes(copyId!)) // 非空：上方 notEqual 已保证
    // 快照语义：不清 inbox（与 rewind 不同）
    assert.equal(h.agent.inbox.cleared, 0)

    // 副本出现在 /sessions（列表 + 完整 id）
    await h.inputText('/sessions')
    const sessionsText = h.texts.at(-1)!
    assert.ok(sessionsText.includes(copyId!)) // 非空：上方 notEqual 已保证
    assert.ok(sessionsText.includes(id))
  } finally {
    await h.close()
  }
})

test('/trees renders the family tree with windows; /tree rewinds rows (0-based line numbers)', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi', turn: 1 })
    await h.inputText('second message')
    await completeTurn(h, { reply: 'hi again', turn: 2 })
    const rootId = h.agent.session.header.id

    await h.inputText('/rewind 0')
    const branchId = h.agent.session.header.id
    await h.inputText('redone')
    await completeTurn(h, { reply: 'fresh reply', turn: 1 })

    // 家族树：根 + 分支；行号全局、从 0 起；当前行 ◀
    await h.inputText('/trees abs 0 -1')
    const tree = h.texts.at(-1)!
    assert.ok(tree.startsWith('会话树（2 个会话）：'))
    assert.ok(tree.includes(`    ${rootId.slice(0, 8)} · ${h.dirs.startCwd}`))
    assert.ok(tree.includes('      0  u hello'))
    assert.ok(tree.includes('      1  a hi'))
    assert.ok(tree.includes('      2  u second message'))
    assert.ok(tree.includes('      3  a hi again'))
    assert.ok(tree.includes(`      └ 分支 ${branchId.slice(0, 8)}（从 #1 后分叉）· 当前`))
    assert.ok(tree.includes('        4  u redone'))
    assert.ok(tree.includes('        5  a fresh reply'))
    assert.ok(tree.endsWith('        5  a fresh reply ◀'))

    // 相对窗口：上 10 行到当前行 = 全部；正负号可省略
    await h.inputText('/trees -10 0')
    assert.equal(h.texts.at(-1), tree)
    await h.inputText('/trees -10 +0')
    assert.equal(h.texts.at(-1), tree)

    // 与树有交集的范围才会收拢：上方 10 行到当前行已经是全部
    await h.inputText('/trees -3 0')
    const tail = h.texts.at(-1)!
    assert.equal(tail.split('\n').at(-1), '        5  a fresh reply ◀')
    assert.ok(tail.includes('\n      3  a hi again\n')) // 根会话的行缩进 6 格

    // 完全没有交集：回参数错误并提示有效行号，不显示任何行（-1 一律按无穷大处理）
    const OUT_OF_RANGE = '参数错误，无可显示内容，当前有效树行编号为0-5。'
    await h.inputText('/trees 3 5')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)
    await h.inputText('/trees abs 8 10')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)
    await h.inputText('/trees abs -1 -1')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)
    await h.inputText('/trees abs 100 200')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)
    // 当前行是末行（5）：上方 30 到 20 行换算后是 -25 到 -15，终点在开头之前
    await h.inputText('/trees -30 -20')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)

    // 窗口只含根的行 → 无分支头；止在当前行之前 → 无 ◀
    await h.inputText('/trees abs 0 1')
    assert.ok(!h.texts.at(-1)!.includes('分支'))
    await h.inputText('/trees abs 4 4')
    assert.ok(!h.texts.at(-1)!.includes('◀'))

    // 用法错误：单参数、止 < 起（abs 的 -1 视为无穷大）
    await h.inputText('/trees -10')
    await h.inputText('/trees abs 4 3')
    await h.inputText('/trees 5')
    await h.inputText('/trees abs -1 0')
    await h.inputText('/trees -5 -6')
    assert.deepEqual(h.texts.slice(-5), Array.from({ length: 5 }, () => TREES_USAGE))

    // /tree a 行（根的回复）：保留到该轮结束；回执无编辑气泡
    await h.inputText('/tree 1')
    const aBranchId = h.agent.session.header.id
    assert.notEqual(aBranchId, branchId)
    assert.equal(h.texts.at(-1), `已回退到该回复之后。新会话 ${aBranchId}；原会话保留，可用 /resume 切回。`)
    assert.equal(h.agent.session.header.parentSession, rootId)
    assert.equal(h.agent.session.inheritedEventCount, 5)
    assert.equal(h.agent.session.events.at(-1)!.type, 'session/end-seed')

    // /tree u 行（树上的用户消息行）：与 /rewind 同款回执 + 编辑气泡，parent = 行所属会话
    await h.inputText('/tree 2')
    const uBranchId = h.agent.session.header.id
    assert.deepEqual(h.texts.slice(-2), [
      `已回退到该消息之前。新会话 ${uBranchId}；原会话保留，可用 /resume 切回。`,
      'second message',
    ])
    assert.equal(h.agent.session.header.parentSession, rootId)
    assert.equal(h.agent.session.inheritedEventCount, 5)
    assert.equal(h.agent.session.events.at(-1)!.type, 'session/end-seed')

    // /tree 第一轮（根会话首条消息所在轮）不可回退；越界与用法
    await h.inputText('/tree 0')
    await h.inputText('/tree 99')
    await h.inputText('/tree')
    assert.deepEqual(h.texts.slice(-3), [FIRST_MESSAGE_TEXT, '没有找到该行：99。', TREE_USAGE])
  } finally {
    await h.close()
  }
})

test('/fork and /tree are refused while running; /trees stays readable', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await h.inputText('/fork')
    assert.equal(h.texts.at(-1), FORK_RUNNING_TEXT)
    await h.inputText('/tree 1')
    assert.equal(h.texts.at(-1), TREE_RUNNING_TEXT)
    await h.inputText('/trees')
    assert.ok(h.texts.at(-1)!.startsWith('会话树（'))
    await h.inputText('/esc')
    await completeTurn(h, { reply: 'hi', turn: 1 })
  } finally {
    await h.close()
  }
})

test('/tree-list is not a command any more: it is delivered as ordinary text', async () => {
  const h = await host()
  try {
    await h.inputText('/tree-list')
    assert.ok(h.agent)
    assert.deepEqual(h.agent.followupCalls.map(message => textOf(message.content)), ['/tree-list'])
  } finally {
    await h.close()
  }
})

test('markdown /trees sends the whole tree inside one text code block; other replies keep blank-line paragraphs', async () => {
  const h = await host({ config: { markdown: true } })
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await completeTurn(h, { reply: 'hi', turn: 1 })
    await h.inputText('second message')
    await completeTurn(h, { reply: 'hi again', turn: 2 })

    // 代码块只作用于树文本：/rewind 列表在 markdown 下仍按空行分段
    await h.inputText('/rewind')
    assert.equal(h.texts.at(-1), '可回退的消息：\n\n0. second message')

    // 整棵树（含首行）放进一个 text 代码块：换行与缩进原样保留，不做段落化。
    // 根会话行用本宿主自己的会话 id（前 8 位）和工作目录拼出。
    const tree = [
      '会话树（1 个会话）：',
      `    ${h.agent.session.header.id.slice(0, 8)} · ${h.dirs.startCwd} · 当前`,
      '      0  u hello',
      '      1  a hi',
      '      2  u second message',
      '      3  a hi again ◀',
    ].join('\n')
    const fence = '`'.repeat(4)
    await h.inputText('/trees')
    assert.equal(h.texts.at(-1), `${fence}text\n${tree}\n${fence}`)
  } finally {
    await h.close()
  }
})
