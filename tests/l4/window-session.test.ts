// L4 black-box: window pinning, command routing, /new and /resume sessions,
// running gates, and no-footer command/modal replies.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  startHarness,
  TURN_ABORTED_TEXT,
  WINDOW_REPLY_TEXT,
  exact,
  footerStatus,
  hold,
  includes,
  includesText,
  isIdleMarker,
  startsWith,
  text,
  toolCall,
} from './lib/index.js'

const RUNNING_NEW_REFUSAL = '当前回合运行中，先 /esc 中断后再 /new。'

test('first say auto-pins silently; /set-window-here and a re-pin both reply without footer', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('pin-run'))

    await h.say('first')
    await h.bubbles.waitFor(includes('pin-run'))
    assert.equal(h.bubbles.has(includes('[窗口]')), false, 'auto-pin must not produce a receipt')

    await h.input('/set-window-here')
    const firstPin = await h.bubbles.waitFor(includes(WINDOW_REPLY_TEXT))
    assert.equal(firstPin, WINDOW_REPLY_TEXT)
    assert.equal(footerStatus(firstPin), null)

    await h.input('/set-window-here')
    await h.wait(() => h.bubbles.countOf(exact(WINDOW_REPLY_TEXT)) === 2, { timeoutMs: 10_000 })
    assert.equal(h.bubbles.countOf(exact(WINDOW_REPLY_TEXT)), 2)
    assert.equal(footerStatus(h.bubbles.last()), null)
  } finally {
    await h.close()
  }
})

test('/set-window-here with extra text or a newline is a normal user message', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const extra = '/set-window-here extra arg'
    const multiline = '/set-window-here\nsecond line'
    h.model.chat(text('extra-ok'), text('multiline-ok'))

    await h.input(extra)
    await h.bubbles.waitFor(includes('extra-ok'))
    assert.equal(h.bubbles.has(includes('[窗口]')), false)
    assert.equal(includesText(h.model.chatAt(0), extra), true)

    await h.input(multiline)
    await h.bubbles.waitFor(includes('multiline-ok'))
    assert.equal(h.bubbles.has(includes('[窗口]')), false)
    assert.equal(includesText(h.model.chatAt(1), '/set-window-here'), true)
    assert.equal(includesText(h.model.chatAt(1), 'second line'), true)
  } finally {
    await h.close()
  }
})

test('/new prepares a new session; the next say gets a different session id', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('session-one'), text('session-two'))

    await h.say('first')
    await h.bubbles.waitFor(includes('session-one'))
    const firstSession = h.model.chatAt(0).sessionId
    assert.equal(typeof firstSession, 'string')
    assert.ok(firstSession!.length > 0) // asserted to be a string just above

    await h.input('/new')
    const prepared = await h.bubbles.waitFor(includes('已准备新会话'))
    const preparedCwd = /将在 (.+) 新建。$/u.exec(prepared)?.[1]
    assert.ok(preparedCwd, `unexpected /new reply: ${prepared}`)

    await h.input('/status')
    const none = await h.bubbles.waitFor(startsWith('session: none'))
    assert.equal(none, `session: none\nnext: 下一条会创建会话的输入将在 ${preparedCwd} 新建会话。`)

    await h.say('second')
    await h.bubbles.waitFor(includes('session-two'))
    const secondSession = h.model.chatAt(1).sessionId
    assert.equal(typeof secondSession, 'string')
    assert.notEqual(secondSession, firstSession)

    await h.input('/status')
    const status = await h.bubbles.waitFor(text => text.startsWith('session: ') && !text.startsWith('session: none'))
    assert.equal(status.split('\n')[0], `session: ${secondSession}`)
    assert.equal(status.includes('next:'), false)
  } finally {
    await h.close()
  }
})

test('/new <~path> creates the directory and updates the cwd shown by /status', { timeout: 60_000 }, async () => {
  const suffix = `.dsh-imi-l4-window-${process.pid}`
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      text('new-dir-done'),
      toolCall('bash', {
        command: `dir=~/${suffix}; test -d "$dir" && rm -rf "$dir" && test ! -e "$dir"`,
        description: 'Verify and clean the prepared session directory',
      }, { id: 'window-cleanup' }),
      { parts: [text('cleanup-done')] },
    )

    await h.input(`/new ~/${suffix}`)
    const prepared = await h.bubbles.waitFor(includes('已准备新会话'))
    const preparedDir = /将在 (.+) 新建。$/u.exec(prepared)?.[1]
    assert.ok(preparedDir, `unexpected /new reply: ${prepared}`)
    assert.equal(preparedDir.startsWith('~'), false, 'the reply must show the expanded path')
    assert.match(preparedDir, new RegExp(`/${suffix}$`, 'u'))
    assert.match(preparedDir, /^\/tmp\//u)

    await h.input('/status')
    const none = await h.bubbles.waitFor(startsWith('session: none'))
    assert.equal(none, `session: none\nnext: 下一条会创建会话的输入将在 ${preparedDir} 新建会话。`)

    await h.say('create it')
    await h.bubbles.waitFor(includes('new-dir-done'))

    await h.input('/status')
    const status = await h.bubbles.waitFor(text => text.startsWith('session: ') && text.includes('cwd: '))
    assert.equal(status.split('\n').find(line => line.startsWith('cwd: ')), `cwd: ${preparedDir}`)

    // Move the window out of the prepared directory before deleting it: a run
    // whose cwd disappears between tool steps fails the turn.
    await h.input('/new ~')
    await h.wait(() => h.bubbles.countOf(includes('已准备新会话')) === 2, { timeoutMs: 10_000 })

    // The prepared directory existed; the cleanup step removes it and verifies.
    await h.say('cleanup')
    await h.bubbles.waitFor(includes('cleanup-done'))
    assert.equal(h.bubbles.texts.some(bubble => bubble.includes('[exit code:')), false)
  } finally {
    await h.close()
  }
})

test('/sessions lists sessions numbered from 0 with a current marker; /resume current and by index work', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('sess-a'), text('sess-b'), text('sess-c'))

    await h.say('first')
    await h.bubbles.waitFor(includes('sess-a'))
    const firstSession = h.model.chatAt(0).sessionId

    await h.input('/new')
    await h.bubbles.waitFor(includes('已准备新会话'))
    await h.say('second')
    await h.bubbles.waitFor(includes('sess-b'))
    const secondSession = h.model.chatAt(1).sessionId
    assert.notEqual(secondSession, firstSession)

    await h.input('/sessions')
    const listing = await h.bubbles.waitFor(startsWith('* 0. '))
    const lines = listing.split('\n')
    assert.equal(lines.length, 2)
    // 行格式 `序号. 名称 · 完整 id · cwd`（序号从 0 起；名称 = 首条用户消息回退，l4 无 title 事件）
    assert.match(lines[0], new RegExp(`^\\* 0\\. .+ · ${secondSession} · .+$`, 'u'))
    assert.match(lines[1], new RegExp(`^  1\\. .+ · ${firstSession} · .+$`, 'u'))
    assert.equal(lines[1].startsWith('*'), false)

    const chatsBeforeResume = h.model.chats().length
    await h.input(`/resume ${secondSession}`)
    const current = await h.bubbles.waitFor(includes('已恢复会话'))
    assert.equal(current, `已恢复会话 ${secondSession}。`)
    assert.equal(h.model.chats().length, chatsBeforeResume, 'resuming the current session must not create a request')

    await h.input('/resume 1')
    const switched = await h.bubbles.waitFor(includes(`已恢复会话 ${firstSession}。`))
    assert.equal(switched, `已恢复会话 ${firstSession}。`)

    await h.say('third')
    await h.bubbles.waitFor(includes('sess-c'))
    assert.equal(h.model.chatAt(2).sessionId, firstSession)
  } finally {
    await h.close()
  }
})

test('running gate: /new is refused while the model request is held', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(hold())

    await h.say('hold me')
    await h.wait(() => h.model.pending().length > 0, { timeoutMs: 10_000 })

    await h.input('/new')
    const refusal = await h.bubbles.waitFor(includes('当前回合运行中'))
    assert.equal(refusal, RUNNING_NEW_REFUSAL)
    assert.equal(footerStatus(refusal), null)
    assert.equal(h.bubbles.has(includes('已准备新会话')), false)

    await h.input('/esc')
    await h.bubbles.waitFor(includes(TURN_ABORTED_TEXT))
    await h.bubbles.waitFor(isIdleMarker, { timeoutMs: 10_000 })
    assert.equal(h.model.pending().length, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/status and /help have no footer; /set-window-here works during approval without cancelling it', { timeout: 60_000 }, async () => {
  const target = `${process.env.HOME}/.dsh-imi-l4-window-approval-${process.pid}.txt`
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      { parts: [text('run-one')], usage: { inputTokens: 1, outputTokens: 1 } },
      toolCall(
        'bash',
        {
          command: `printf ok > ${target} && printf ok && rm -f ${target}`,
          description: 'Write a marker outside the workspace',
          sandbox_permissions: 'danger-full-access',
          justification: 'Need to write outside the workspace to exercise the approval modal',
        },
        { id: 'window-approval' },
      ),
      { parts: [text('run-two')], usage: { inputTokens: 2, outputTokens: 1 } },
    )

    await h.say('first')
    await h.bubbles.waitFor(includes('run-one'))

    await h.input('/status')
    const status = await h.bubbles.waitFor(startsWith('session: '))
    assert.equal(footerStatus(status), null)
    assert.match(status, /^ctx: /mu)

    await h.input('/help')
    const help = await h.bubbles.waitFor(startsWith('可用命令：'))
    assert.equal(footerStatus(help), null)

    await h.say('second')
    const prompt = await h.bubbles.waitFor(startsWith('[审批]'), { timeoutMs: 15_000 })
    assert.equal(footerStatus(prompt), null)
    assert.match(prompt, /回复：允许 \/ 拒绝；\/esc 拒绝$/mu)
    const chatsBeforePin = h.model.chats().length

    await h.input('/set-window-here')
    const receipt = await h.bubbles.waitFor(includes(WINDOW_REPLY_TEXT))
    assert.equal(receipt, WINDOW_REPLY_TEXT)
    assert.equal(footerStatus(receipt), null)
    assert.equal(h.model.chats().length, chatsBeforePin, 'the pin must not be sent to the model')
    assert.equal(h.bubbles.has(startsWith('[审批]')), true, 'the approval prompt must still be waiting')

    await h.input('允许')
    const final = await h.bubbles.waitFor(includes('run-two'), { timeoutMs: 15_000 })
    assert.equal(footerStatus(final), 'running')
    assert.equal(h.model.chats().length, chatsBeforePin + 1)
    await h.wait(() => h.bubbles.countOf(isIdleMarker) >= 2, { timeoutMs: 15_000 })
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})
