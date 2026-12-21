// L4 black-box (real DSH): /rewind、/fork、/trees、/tree against the real
// host seed contract（markedSeed 子会话的真实续聊验证：被丢的消息不出现在
// 模型请求历史里；/fork 副本可被 /resume 重新驱动）。
// 注意：真实宿主首轮 turn/start 之前有内部上下文事件（agent-instructions
// 等），因此根会话第一条用户消息的 turnBoundary ≥ 0、可回退——与 TUI 同判
// 定（turn/start 在 seq 0 才是第一轮）；「不能回退到第一条消息之前」在
// 真实宿主不可达，由 L1/L2 的 0 起最小日志覆盖。

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness, exact, includes, startsWith, text, toolCall } from './lib/index.js'

test('rewind lists (0-based), rewinds with receipt + edit bubble, and truncates real history', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('first reply'), text('second reply'), text('third reply'), text('after resume'))

    await h.say('first msg')
    await h.bubbles.waitFor(includes('first reply'))
    const rootSession = h.model.chatAt(0).sessionId

    await h.say('second msg')
    await h.bubbles.waitFor(includes('second reply'))
    assert.equal(h.model.chatAt(1).sessionId, rootSession)

    // 真实宿主：两条用户消息都可回退（最新在前）
    await h.input('/rewind')
    const list = await h.bubbles.waitFor(startsWith('可回退的消息：'))
    assert.equal(list, '可回退的消息：\n0. second msg\n1. first msg')

    await h.input('/rewind 0')
    const receipt = await h.bubbles.waitFor(startsWith('已回退到该消息之前。'))
    const branchSession = /^已回退到该消息之前。新会话 (.+?)；原会话保留，可用 \/resume 切回。$/u.exec(receipt)?.[1]
    assert.ok(branchSession)
    assert.notEqual(branchSession, rootSession)
    assert.equal(await h.bubbles.waitFor(exact('second msg')), 'second msg')

    await h.input('/status')
    const status = await h.bubbles.waitFor(line => line.startsWith('session: ') && line.includes(branchSession))
    assert.equal(status.split('\n')[0], `session: ${branchSession}`)

    // 新分支续聊：模型请求历史含第一轮、不含被丢的第二轮（真实 markedSeed 合同）
    await h.say('third msg')
    await h.bubbles.waitFor(includes('third reply'))
    const request = h.model.chatAt(2)
    assert.equal(request.sessionId, branchSession)
    const history = JSON.stringify(request.messages)
    assert.ok(history.includes('first msg'))
    assert.ok(history.includes('first reply'))
    assert.ok(!history.includes('second msg'), 'the dropped turn must not reach the model')
    assert.ok(!history.includes('second reply'))

    // 源会话原样保留：出现在 /sessions，可被 /resume 切回且历史完整
    await h.input('/sessions')
    const sessions = await h.bubbles.waitFor(startsWith('* 0. '))
    assert.ok(sessions.includes(branchSession))
    assert.ok(sessions.includes(rootSession!)) // the root chat request's session id

    await h.input(`/resume ${rootSession}`)
    await h.bubbles.waitFor(exact(`已恢复会话 ${rootSession}。`))
    await h.say('fourth msg')
    await h.bubbles.waitFor(includes('after resume'))
    const resumed = h.model.chatAt(3)
    assert.equal(resumed.sessionId, rootSession)
    const resumedHistory = JSON.stringify(resumed.messages)
    assert.ok(resumedHistory.includes('second msg'))
    assert.ok(resumedHistory.includes('second reply'))
  } finally {
    await h.close()
  }
})

test('/trees renders the real family (0-based line numbers); /tree keeps the whole step of an assistant row', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('first reply'), text('second reply'), text('branch reply'), text('after tree'))

    await h.say('first msg')
    await h.bubbles.waitFor(includes('first reply'))
    const rootSession = h.model.chatAt(0).sessionId
    await h.say('second msg')
    await h.bubbles.waitFor(includes('second reply'))

    await h.input('/rewind 0')
    const receipt = await h.bubbles.waitFor(startsWith('已回退到该消息之前。'))
    const branchSession = /^已回退到该消息之前。新会话 (.+?)；/.exec(receipt)?.[1]
    assert.ok(branchSession)
    await h.bubbles.waitFor(exact('second msg'))
    await h.say('branch msg')
    await h.bubbles.waitFor(includes('branch reply'))

    // 树：根的全部行（0-3）+ 分支的行（4-5）；主干在前；锚 = #1；当前行 ◀
    await h.input('/trees abs 0 -1')
    const tree = await h.bubbles.waitFor(startsWith('会话树（2 个会话）：'))
    assert.ok(tree.includes(`    ${rootSession?.slice(0, 8)} · `))
    assert.ok(tree.includes('      0  u first msg'))
    assert.ok(tree.includes('      1  a first reply'))
    assert.ok(tree.includes('      2  u second msg'))
    assert.ok(tree.includes('      3  a second reply'))
    assert.ok(tree.includes(`      └ 分支 ${branchSession.slice(0, 8)}（从 #1 后分叉）· 当前`))
    assert.ok(tree.includes('        4  u branch msg'))
    assert.ok(tree.endsWith('        5  a branch reply ◀'))

    // a 行（根的 first reply）：回退到该回复之后——历史保留该轮、丢弃其后
    await h.input('/tree 1')
    const treeReceipt = await h.bubbles.waitFor(startsWith('已回退到该回复之后。'))
    const treeBranch = /^已回退到该回复之后。新会话 (.+?)；原会话保留，可用 \/resume 切回。$/u.exec(treeReceipt)?.[1]
    assert.ok(treeBranch)
    await h.say('after tree msg')
    await h.bubbles.waitFor(includes('after tree'))
    const treeRequest = h.model.chatAt(3)
    assert.equal(treeRequest.sessionId, treeBranch)
    const treeHistory = JSON.stringify(treeRequest.messages)
    assert.ok(treeHistory.includes('first msg'))
    assert.ok(treeHistory.includes('first reply'))
    assert.ok(!treeHistory.includes('second msg'))
    assert.ok(!treeHistory.includes('branch msg'))
  } finally {
    await h.close()
  }
})

test('fork copies the log without switching; the copy resumes and keeps history', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('fork reply'), text('still original'), text('from the copy'))

    await h.say('original msg')
    await h.bubbles.waitFor(includes('fork reply'))
    const originalSession = h.model.chatAt(0).sessionId

    await h.input('/fork')
    const forked = await h.bubbles.waitFor(startsWith('已分叉（'))
    const copySession = /^已分叉（(.+?)）——仍在原会话中。切换：\/resume \1$/u.exec(forked)?.[1]
    assert.ok(copySession)
    assert.notEqual(copySession, originalSession)

    // 不切换：下一条消息仍进原会话
    await h.say('stay here')
    await h.bubbles.waitFor(includes('still original'))
    assert.equal(h.model.chatAt(1).sessionId, originalSession)

    // 副本是可恢复的普通会话：resume 后历史完整、可续聊
    await h.input(`/resume ${copySession}`)
    await h.bubbles.waitFor(exact(`已恢复会话 ${copySession}。`))
    await h.say('copy continues')
    await h.bubbles.waitFor(includes('from the copy'))
    const copyRequest = h.model.chatAt(2)
    assert.equal(copyRequest.sessionId, copySession)
    const copyHistory = JSON.stringify(copyRequest.messages)
    assert.ok(copyHistory.includes('original msg'))
    assert.ok(copyHistory.includes('fork reply'))
    assert.ok(!copyHistory.includes('stay here'), 'the fork snapshot must not contain post-fork events')
  } finally {
    await h.close()
  }
})

test('tree mid-turn assistant row: real host accepts the seed with the synthetic forked closer', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // 一个多步轮：step 1 = 正文 + bash 工具调用；step 2 = 收尾正文。
    h.model.chat(
      { parts: [text('step one reply'), toolCall('bash', {
        command: 'echo l4-tree-probe',
        description: 'Probe that the cut step keeps its tool result',
      }, { id: 'tree-probe' })] },
      text('step two reply'),
      text('after cut reply'),
    )

    await h.say('multi step msg')
    await h.bubbles.waitFor(includes('step two reply'))
    assert.equal(h.model.chatAt(1).messages.length > 0, true)

    // 行：0 = u（multi step msg）、1 = a（step one reply）、2 = a（step two reply）
    await h.input('/trees abs 0 -1')
    const tree = await h.bubbles.waitFor(startsWith('会话树（1 个会话）：'))
    assert.ok(tree.includes('      0  u multi step msg'))
    assert.ok(tree.includes('      1  a step one reply'))
    assert.ok(tree.endsWith('      2  a step two reply ◀'))

    // /tree 1：a 行 → 切口 = step 1 的 step/end（保留工具调用与结果），
    // 其后丢弃 → seed 补合成 turn/end{kind:'forked'}——真实宿主必须接受。
    await h.input('/tree 1')
    const receipt = await h.bubbles.waitFor(startsWith('已回退到该回复之后。'))
    const branchSession = /^已回退到该回复之后。新会话 (.+?)；原会话保留，可用 \/resume 切回。$/u.exec(receipt)?.[1]
    assert.ok(branchSession)

    // 真实宿主接受 seed 且续聊正常：请求 3 落在新分支，历史含 step 1（含工具
    // 结果）、不含 step 2。
    await h.say('after cut msg')
    await h.bubbles.waitFor(includes('after cut reply'))
    const request = h.model.chatAt(2)
    assert.equal(request.sessionId, branchSession)
    const history = JSON.stringify(request.messages)
    assert.ok(history.includes('multi step msg'))
    assert.ok(history.includes('step one reply'))
    assert.ok(history.includes('l4-tree-probe'), 'the kept step must carry its tool call')
    assert.ok(!history.includes('step two reply'), 'the dropped step must not reach the model')
  } finally {
    await h.close()
  }
})
