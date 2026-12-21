// L2 acceptance: /resume precheck/switch, reset-first, /sessions and /new.
// Host services simulate DSH session persistence and agent handles.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { WindowHost, WindowHostOptions } from '../helpers/acceptance-host.js'
import {
  DISCARD_TEXT,
  NO_SESSIONS_TEXT,
  RESUME_USAGE_TEXT,
} from '../helpers/golden-texts.js'

async function readyHost(options: WindowHostOptions = {}): Promise<WindowHost> {
  const h = await createWindowHost(options)
  await h.inputText('hello')
  const agent = h.agent
  assert.ok(agent)
  const [message] = h.claimNext(agent)
  h.step(agent, { turn: agent.turnSeq, step: 1 })
  h.showMessage(agent, message)
  h.finishTurn(agent, 'completed')
  await h.settle()
  return h
}

test('/resume without an argument uses the fixed usage text', async () => {
  const h = await readyHost()
  try {
    await h.inputText('/resume')
    assert.deepEqual(h.texts.slice(-1), [RESUME_USAGE_TEXT])
  } finally {
    await h.close()
  }
})

test('/resume to the current session short-circuits without dispose/reset', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    const id = h.agent.session.header.id
    const beforeDispose = h.services.disposeCalls.length
    await h.inputText(`/resume ${id}`)
    assert.deepEqual(h.texts.slice(-1), [`已恢复会话 ${id}。`])
    assert.equal(h.services.disposeCalls.length, beforeDispose)
    assert.equal(h.agent.session.header.id, id)
  } finally {
    await h.close()
  }
})

test('/resume not found preserves the current session', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    const id = h.agent.session.header.id
    await h.inputText('/resume missing-session')
    assert.deepEqual(h.texts.slice(-1), ['没有找到会话：missing-session。'])
    assert.equal(h.agent.session.header.id, id)
  } finally {
    await h.close()
  }
})

test('/resume occupied preserves the current session', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    const error = new Error('already owned')
    error.name = 'SessionAlreadyOwnedError'
    h.services.state.openError = error
    const id = h.agent.session.header.id
    await h.inputText('/resume session-b')
    assert.deepEqual(h.texts.slice(-1), ['会话正被其他窗口或进程使用：session-b。'])
    assert.equal(h.agent.session.header.id, id)
  } finally {
    await h.close()
  }
})

test('/resume precheck failure preserves the current session', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    h.services.state.openError = new Error('read failed')
    const id = h.agent.session.header.id
    await h.inputText('/resume session-b')
    assert.deepEqual(h.texts.slice(-1), ['恢复会话失败：read failed。'])
    assert.equal(h.agent.session.header.id, id)
  } finally {
    await h.close()
  }
})

test('/resume load failure does not roll back; old session is released', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    h.services.state.resumeError = new Error('load boom')
    const oldId = h.agent.session.header.id
    await h.inputText('/resume session-b')
    assert.deepEqual(h.texts.slice(-1), ['恢复会话失败：load boom。'])
    assert.equal(h.agent, null)
    assert.ok(h.services.disposeCalls.includes(oldId))
  } finally {
    await h.close()
  }
})

test('/resume success uses the target session facts', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    const oldId = h.agent.session.header.id
    await h.inputText('/resume session-b')
    assert.deepEqual(h.texts.slice(-1), ['已恢复会话 session-b。'])
    assert.equal(h.agent.session.header.id, 'session-b')
    assert.equal(h.agent.session.header.cwd, '/tmp/session-b')
    assert.ok(h.services.disposeCalls.includes(oldId))
  } finally {
    await h.close()
  }
})

test('/resume running is reset-first: old pending input is discarded, target attaches', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    assert.ok(agent)
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn: agent.turnSeq, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('queued steer') // pending delivery in old session
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })

    await h.inputText('/resume session-b')
    assert.ok(h.agent)
    const texts = h.texts
    assert.ok(texts.includes(DISCARD_TEXT))
    assert.deepEqual(texts.slice(-1), ['已恢复会话 session-b。'])
    assert.equal(h.agent.session.header.id, 'session-b')
  } finally {
    await h.close()
  }
})

test('/sessions lists current first with the fixed line format and hides subagents', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    const id = h.agent.session.header.id
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    h.services.addSession({
      id: 'sub-1',
      cwd: '/tmp/sub',
      origin: 'subagent',
      createdAt: 2000,
    })

    await h.inputText('/sessions')
    assert.deepEqual(h.texts.slice(-1), [
      // 名称回退链：当前会话 live 日志首条用户消息；session-b 日志空 → cwd 目录名
      `* 0. hello · ${id} · ${h.dirs.startCwd}\n  1. session-b · session-b · /tmp/session-b`,
    ])
  } finally {
    await h.close()
  }
})

test('/sessions with no snapshots keeps the empty reply', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('/sessions')
    assert.deepEqual(h.texts, [NO_SESSIONS_TEXT])
  } finally {
    await h.close()
  }
})

test('/resume numeric index (0-based) resolves against the current /sessions list', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    // 宿主时钟只在 advance 时走：先推进，切换后的 touch 时间戳才晚于原会话，session-b 才排在编号 0
    await h.advance(50)
    await h.inputText('/resume 1')
    assert.deepEqual(h.texts.slice(-1), ['已恢复会话 session-b。'])
    assert.equal(h.agent.session.header.id, 'session-b')

    // 编号 0 现在是当前会话（最近使用）：不切换；+ 号可省略也可写出
    const currentId = h.agent.session.header.id
    await h.inputText('/resume 0')
    assert.deepEqual(h.texts.slice(-1), [`已恢复会话 ${currentId}。`])
    assert.equal(h.agent.session.header.id, currentId)
    await h.inputText('/resume +0')
    assert.deepEqual(h.texts.slice(-1), [`已恢复会话 ${currentId}。`])
    assert.equal(h.agent.session.header.id, currentId)
  } finally {
    await h.close()
  }
})

test('/new without an active session prepares a new one without creating it', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('/new')
    assert.deepEqual(h.texts.slice(-1), [
      `已准备新会话，下一条会创建会话的输入将在 ${h.dirs.startCwd} 新建。`,
    ])
    assert.equal(h.agent, null)
    await h.inputText('/status')
    assert.deepEqual(h.texts.slice(-1), [
      `session: none\nnext: 下一条会创建会话的输入将在 ${h.dirs.startCwd} 新建会话。`,
    ])
  } finally {
    await h.close()
  }
})

test('/resume load failure while the old turn was running appends the interrupted line', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    h.services.addSession({ id: 'session-b', cwd: '/tmp/session-b', createdAt: 500 })
    h.services.state.resumeError = new Error('load boom')
    await h.inputText('/resume session-b')
    assert.deepEqual(h.texts.slice(-1), [
      '恢复会话失败：load boom。\n当前回合已中断。',
    ])
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})
