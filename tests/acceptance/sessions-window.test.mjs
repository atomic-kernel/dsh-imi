// L2 acceptance: /sessions 参数化窗口与每行会话名称（标题回退链、全局序号坐标、
// 用法错误、窗口空）。行为规范 commands-and-config §3 / window-and-sessions §5；
// 设计 docs/impl/sessions-name-window.md。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.mjs'
import { NO_SESSIONS_TEXT, SESSIONS_USAGE_TEXT } from '../helpers/golden-texts.mjs'

async function host(options) {
  return createWindowHost(options)
}

/** 带 initial 事件的持久化会话（事件 seq 由 fake session 自动续编）。 */
function addSessionWithEvents(h, { id, cwd, events = [] }) {
  const session = h.services.addSession({ id, cwd })
  for (const [type, data] of events) {
    session.append(type, data, { time: h.clock.now() + 1 })
  }
  return session
}

/** 无会话实体的快照行：open() 只回 {close}（无 read 面）→ 名称按缺失回退 cwd 目录名。 */
function addSnapshotOnly(h, { id, cwd }) {
  h.services.snapshots.push({ id, header: { id, cwd, createdAt: h.clock.now() } })
}

test('/sessions names rows via the title fallback chain and marks the current session', async () => {
  const h = await host()
  try {
    // 先加历史会话（createdAt 同刻 → id 升序），再建当前会话（时间推进 → MRU 在前）
    addSessionWithEvents(h, { id: 'a-titled', cwd: '/w/t', events: [
      ['session/title', { title: '第一版' }],
      ['session/title', { title: '   ' }], // 空白 title：缺失，不覆盖
      ['session/title', { title: '终版标题' }], // last-wins
    ] })
    addSessionWithEvents(h, { id: 'b-prompt', cwd: '/w/p', events: [
      ['user/message', { source: { kind: 'plugin' }, content: [{ type: 'text', text: '注入消息' }] }],
      ['user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第一条\n多行输入' }] }],
    ] })
    addSessionWithEvents(h, { id: 'c-empty-log', cwd: '/w/e' }) // 日志可读但空 → cwd 目录名
    addSnapshotOnly(h, { id: 'd-no-log', cwd: '/w/n' }) // 日志不可得 → cwd 目录名

    await h.advance(50)
    await h.inputText('hello') // 当前会话（live 快照）
    const currentId = h.agent.session.header.id
    const [message] = h.claimNext(h.agent)
    h.showMessage(h.agent, message) // 首条用户消息进 live 日志

    await h.inputText('/sessions')
    assert.deepEqual(h.texts.at(-1).split('\n'), [
      `* 1. hello · ${currentId} · ${h.dirs.startCwd}`,
      '  2. 终版标题 · a-titled · /w/t',
      '  3. 第一条 · b-prompt · /w/p',
      '  4. e · c-empty-log · /w/e',
      '  5. n · d-no-log · /w/n',
    ])
  } finally {
    await h.close()
  }
})

test('/sessions windows rows by global index; empty window and usage errors are fixed texts', async () => {
  const h = await host()
  try {
    // 12 个无日志会话（名称回退 cwd 目录名）；createdAt 同刻 → id 升序 = 全局序号
    for (let i = 1; i <= 12; i += 1) {
      const id = `w${String(i).padStart(2, '0')}`
      addSnapshotOnly(h, { id, cwd: `/w${i}` })
    }

    await h.inputText('/sessions')
    assert.deepEqual(h.texts.at(-1).split('\n'),
      Array.from({ length: 10 }, (_, i) =>
        `  ${i + 1}. w${i + 1} · w${String(i + 1).padStart(2, '0')} · /w${i + 1}`))

    await h.inputText('/sessions -1')
    assert.equal(h.texts.at(-1).split('\n').length, 12)

    await h.inputText('/sessions 2')
    assert.deepEqual(h.texts.at(-1).split('\n'), ['  1. w1 · w01 · /w1', '  2. w2 · w02 · /w2'])

    // 全局序号窗口：行号不因窗口重排
    await h.inputText('/sessions 3 5')
    assert.deepEqual(h.texts.at(-1).split('\n'), [
      '  3. w3 · w03 · /w3',
      '  4. w4 · w04 · /w4',
      '  5. w5 · w05 · /w5',
    ])

    // 窗口越界收拢
    await h.inputText('/sessions 10 20')
    assert.deepEqual(h.texts.at(-1).split('\n'), [
      '  10. w10 · w10 · /w10',
      '  11. w11 · w11 · /w11',
      '  12. w12 · w12 · /w12',
    ])

    // 窗口空
    await h.inputText('/sessions 20 30')
    assert.equal(h.texts.at(-1), NO_SESSIONS_TEXT)

    // 用法错误
    for (const line of ['/sessions 1 1', '/sessions 0', '/sessions -2', '/sessions -1 5',
      '/sessions 5 -1', '/sessions 1.5', '/sessions abc', '/sessions 1 2 3']) {
      await h.inputText(line)
      assert.equal(h.texts.at(-1), SESSIONS_USAGE_TEXT, line)
    }
  } finally {
    await h.close()
  }
})

test('/resume numeric targets use the global coordinates of the full sorted list', async () => {
  const h = await host()
  try {
    for (let i = 1; i <= 12; i += 1) {
      const id = `w${String(i).padStart(2, '0')}`
      addSnapshotOnly(h, { id, cwd: `/w${i}` })
    }

    // 第 12 行：此前被 slice(0,10) 挡住，现在全局序号可达
    await h.inputText('/resume 12')
    assert.equal(h.texts.at(-1), '已恢复会话 w12。')
    assert.equal(h.agent.session.header.id, 'w12')

    // 越界仍是 not-found（原始参数回显）
    await h.inputText('/resume 13')
    assert.equal(h.texts.at(-1), '没有找到会话：13。')
  } finally {
    await h.close()
  }
})
