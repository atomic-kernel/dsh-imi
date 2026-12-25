// L4 black-box (real DSH): /rewind、/fork、/trees、/tree against the real
// host fork contract（data.fork + createFromData 子会话的真实续聊验证：被丢的
// 消息不出现在模型请求历史里；/fork 副本可被 /resume 重新驱动；插话回退保留
// 其前已完成的步骤；/trees 打印压缩行且行号只覆盖 u/a；无正文 a 行预览工具摘要）。
// 注意：真实宿主首轮 turn/start 之前有内部上下文事件（agent-instructions
// 等），因此根会话第一条用户消息的领取锚定 at ≥ 0、可回退；「不能回退到
// 第一条消息之前」在真实宿主不可达，由 L1/L2 的 0 起最小日志覆盖。

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness, exact, hold, includes, startsWith, text, toolCall } from './lib/index.js'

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
    const editBubble = '已删除输入框内容（可复制编辑）：\nsecond msg'
    assert.equal(await h.bubbles.waitFor(exact(editBubble)), editBubble)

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
    await h.bubbles.waitFor(exact('已删除输入框内容（可复制编辑）：\nsecond msg'))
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

test('rewind on a steer message keeps the completed steps before it (claim anchoring)', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // 轮内两步：step 1 = 工具调用（held）；插话在 step 2 被领取；step 2 = 收尾正文。
    h.model.chat(
      hold(),
      text('step two reply'),
      text('after rewind reply'),
    )

    await h.say('first msg')
    await h.wait(() => h.model.pending().length > 0)
    await h.say('steer msg')
    const held = h.model.pending()[0]!
    held.respond({ parts: [toolCall('bash', {
      command: 'echo l4-steer-keeps-step',
      description: 'Step one tool; its call must survive the steer rewind',
    })] })
    await h.bubbles.waitFor(includes('step two reply'))
    assert.ok(h.bubbles.has(includes('[插话] 已进入当前回合')))

    // 插话消息（最新候选）回退：新分支保留 step 1、丢弃 step 2。
    await h.input('/rewind 0')
    const receipt = await h.bubbles.waitFor(startsWith('已回退到该消息之前。'))
    const branchSession = /^已回退到该消息之前。新会话 (.+?)；原会话保留，可用 \/resume 切回。$/u.exec(receipt)?.[1]
    assert.ok(branchSession)
    const steerEdit = '已删除输入框内容（可复制编辑）：\nsteer msg'
    assert.equal(await h.bubbles.waitFor(exact(steerEdit)), steerEdit)

    await h.say('after rewind msg')
    await h.bubbles.waitFor(includes('after rewind reply'))
    const request = h.model.chatAt(2)
    assert.equal(request.sessionId, branchSession)
    const history = JSON.stringify(request.messages)
    assert.ok(history.includes('first msg'), 'the completed step must survive the steer rewind')
    assert.ok(history.includes('l4-steer-keeps-step'), 'the kept step must carry its tool result')
    assert.ok(!history.includes('steer msg'), 'the rewound steer must not reach the model')
    assert.ok(!history.includes('step two reply'))
  } finally {
    await h.close()
  }
})

test('/trees prints compaction rows between own rows without taking line numbers', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('first reply'), text('second reply'))
    h.model.compaction(text('压缩摘要首行\n第二行不显示'))

    await h.say('first msg')
    await h.bubbles.waitFor(includes('first reply'))
    await h.input('/compact')
    await h.bubbles.waitFor(includes('压缩已结束'))
    await h.say('second msg')
    await h.bubbles.waitFor(includes('second reply'))

    await h.input('/trees abs 0 -1')
    const tree = await h.bubbles.waitFor(startsWith('会话树（1 个会话）：'))
    assert.ok(tree.includes('      0  u first msg'))
    assert.ok(tree.includes('      1  a first reply'))
    assert.ok(tree.includes('         c 压缩摘要首行'))
    assert.ok(!tree.includes('第二行不显示'), 'the compaction preview takes the first non-empty line only')
    assert.ok(tree.includes('      2  u second msg'))
    assert.ok(tree.endsWith('      3  a second reply ◀'))

    // 窗口裁剪：压缩行随其后紧邻的自有行（行 2）显隐。（waitFor 会扫到旧树气泡，
    // 用窗口内容区分：上行窗口无 second msg、下行窗口无 first msg。）
    await h.input('/trees abs 0 1')
    const topWindow = await h.bubbles.waitFor(tree => tree.startsWith('会话树') && !tree.includes('second msg'))
    assert.ok(!topWindow.includes('c 压缩摘要首行'))
    await h.input('/trees abs 2 3')
    const bottomWindow = await h.bubbles.waitFor(tree => tree.startsWith('会话树') && tree.includes('second msg') && !tree.includes('first msg'))
    assert.ok(bottomWindow.includes('c 压缩摘要首行'))
  } finally {
    await h.close()
  }
})

test('/trees previews a textless assistant row with its tool-call summary', { timeout: 120_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // step 1 = 无正文、只有工具调用的回复；step 2 = 收尾正文。
    h.model.chat(
      { parts: [toolCall('bash', {
        command: 'echo l4-a-preview',
        description: 'Textless assistant row: the preview must list the tool name',
      })] },
      text('done'),
    )

    await h.say('run tools')
    await h.bubbles.waitFor(includes('done'))

    await h.input('/trees abs 0 -1')
    const tree = await h.bubbles.waitFor(startsWith('会话树（1 个会话）：'))
    assert.ok(tree.includes('      0  u run tools'))
    assert.ok(tree.includes('      1  a bash'))
    assert.ok(tree.endsWith('      2  a done ◀'))
  } finally {
    await h.close()
  }
})
