// L2 acceptance: /rewind、/fork、/tree-list、/tree 的用户可见行为（fake host
// services，真实 session/input/output 装配）。fake agents.create 尊重
// seed/meta/inheritedEventCount 合同，persistence.open 支持读回事件。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.mjs'
import { assistantMessage, textStream } from '../helpers/acceptance-events.mjs'

async function host(options) {
  return createWindowHost(options)
}

async function completeTurn(h, { text = 'hi', reply = 'hello', turn, step = 1 } = {}) {
  const agent = h.agent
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

const NO_SESSION_TEXT = '请先发一条普通消息创建会话。'
const REWIND_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /rewind。'
const FORK_RUNNING_TEXT = '回合运行中，无法分叉会话。'
const TREE_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /tree。'
const TREE_LIST_USAGE = '用法：/tree-list | /tree-list abs <起> <止> | /tree-list <起> <止>'
const TREE_USAGE = '用法：/tree <行号>；用 /tree-list 查看树。'
const FIRST_MESSAGE_TEXT = '不能回退到第一条消息之前。'

test('no session: the four family commands reply with the no-session text', async () => {
  const h = await host()
  try {
    for (const line of ['/rewind', '/fork', '/tree-list', '/tree 1']) {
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
    await completeTurn(h, { reply: 'hi', turn: 1 })
    await h.inputText('second message')
    await completeTurn(h, { reply: 'hi again', turn: 2 })

    await h.inputText('/rewind')
    // 根会话第一轮（hello）预过滤不列出
    assert.deepEqual(h.texts.slice(-1), ['可回退的消息：\n1. second message'])

    const oldId = h.agent.session.header.id
    await h.inputText('/rewind 1')
    const newId = h.agent.session.header.id
    assert.notEqual(newId, oldId)
    assert.deepEqual(h.texts.slice(-2), [
      `已回退到该消息之前。新会话 ${newId}；原会话保留，可用 /resume 切回。`,
      'second message',
    ])

    // 新分支的日志 = 旧 turn1 前缀 + 标记（inheritedEventCount = 前缀长）
    assert.equal(h.agent.session.header.parentSession, oldId)
    assert.equal(h.agent.session.inheritedEventCount, 5)
    assert.equal(h.agent.session.events.at(-1).type, 'session/end-seed')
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
    await h.inputText('/rewind 0')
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
    await completeTurn(h, { reply: 'hi', turn: 1 })
    const id = h.agent.session.header.id

    await h.inputText('/fork')
    const forkText = h.texts.at(-1)
    const copyId = /^已分叉（(.+?)）——仍在原会话中。切换：\/resume \1$/.exec(forkText)?.[1]
    assert.notEqual(copyId, undefined)
    assert.notEqual(copyId, id)

    assert.equal(h.agent.session.header.id, id)
    assert.ok(h.services.disposeCalls.includes(copyId))
    // 快照语义：不清 inbox（与 rewind 不同）
    assert.equal(h.agent.inbox.cleared, 0)

    // 副本出现在 /sessions（列表 + 完整 id）
    await h.inputText('/sessions')
    const sessionsText = h.texts.at(-1)
    assert.ok(sessionsText.includes(copyId))
    assert.ok(sessionsText.includes(id))
  } finally {
    await h.close()
  }
})

test('/tree-list renders the family tree with windows; /tree rewinds rows', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await completeTurn(h, { reply: 'hi', turn: 1 })
    await h.inputText('second message')
    await completeTurn(h, { reply: 'hi again', turn: 2 })
    const rootId = h.agent.session.header.id

    await h.inputText('/rewind 1')
    const branchId = h.agent.session.header.id
    await h.inputText('redone')
    await completeTurn(h, { reply: 'fresh reply', turn: 1 })

    // 家族树：根 + 分支；行号全局；当前行 ◀
    await h.inputText('/tree-list abs 0 -1')
    const tree = h.texts.at(-1)
    assert.ok(tree.startsWith('会话树（2 个会话）：'))
    assert.ok(tree.includes(`    ${rootId.slice(0, 8)} · ${h.dirs.startCwd}`))
    assert.ok(tree.includes('      1  u hello'))
    assert.ok(tree.includes('      2  a hi'))
    assert.ok(tree.includes('      3  u second message'))
    assert.ok(tree.includes('      4  a hi again'))
    assert.ok(tree.includes(`      └ 分支 ${branchId.slice(0, 8)}（从 #2 后分叉）· 当前`))
    assert.ok(tree.includes('        5  u redone'))
    assert.ok(tree.includes('        6  a fresh reply'))
    assert.ok(tree.endsWith('        6  a fresh reply ◀'))

    // 相对窗口：上 10 行到当前行 = 全部；窗口只含根的行 → 无分支头；止在当前行外 → 无 ◀
    await h.inputText('/tree-list -10 +0')
    assert.equal(h.texts.at(-1), tree)
    await h.inputText('/tree-list abs 1 2')
    assert.ok(!h.texts.at(-1).includes('分支'))
    await h.inputText('/tree-list abs 5 5')
    assert.ok(!h.texts.at(-1).includes('◀'))

    // 用法错误：单参数、止 < 起、非法行址
    await h.inputText('/tree-list -10')
    await h.inputText('/tree-list abs 5 3')
    await h.inputText('/tree-list 5')
    assert.deepEqual(h.texts.slice(-3), [TREE_LIST_USAGE, TREE_LIST_USAGE, TREE_LIST_USAGE])

    // /tree a 行（根的回复）：保留到该轮结束；回执无编辑气泡
    await h.inputText('/tree 2')
    const aBranchId = h.agent.session.header.id
    assert.notEqual(aBranchId, branchId)
    assert.equal(h.texts.at(-1), `已回退到该回复之后。新会话 ${aBranchId}；原会话保留，可用 /resume 切回。`)
    assert.equal(h.agent.session.header.parentSession, rootId)
    assert.equal(h.agent.session.inheritedEventCount, 5)
    assert.equal(h.agent.session.events.at(-1).type, 'session/end-seed')

    // /tree u 行（树上的用户消息行）：与 /rewind 同款回执 + 编辑气泡，parent = 行所属会话
    await h.inputText('/tree 3')
    const uBranchId = h.agent.session.header.id
    assert.deepEqual(h.texts.slice(-2), [
      `已回退到该消息之前。新会话 ${uBranchId}；原会话保留，可用 /resume 切回。`,
      'second message',
    ])
    assert.equal(h.agent.session.header.parentSession, rootId)
    assert.equal(h.agent.session.inheritedEventCount, 5)
    assert.equal(h.agent.session.events.at(-1).type, 'session/end-seed')

    // /tree 第一轮（根会话首条消息所在轮）不可回退；越界与用法
    await h.inputText('/tree 1')
    await h.inputText('/tree 99')
    await h.inputText('/tree')
    assert.deepEqual(h.texts.slice(-3), [FIRST_MESSAGE_TEXT, '没有找到该行：99。', TREE_USAGE])
  } finally {
    await h.close()
  }
})

test('/fork and /tree are refused while running; /tree-list stays readable', async () => {
  const h = await host()
  try {
    await h.inputText('hello')
    await h.inputText('/fork')
    assert.equal(h.texts.at(-1), FORK_RUNNING_TEXT)
    await h.inputText('/tree 1')
    assert.equal(h.texts.at(-1), TREE_RUNNING_TEXT)
    await h.inputText('/tree-list')
    assert.ok(h.texts.at(-1).startsWith('会话树（'))
    await h.inputText('/esc')
    await completeTurn(h, { reply: 'hi', turn: 1 })
  } finally {
    await h.close()
  }
})
