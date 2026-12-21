// L2 acceptance: /sessions 参数化窗口与每行会话名称（标题回退链、0 起的全局序号坐标、
// 用法错误、窗口收拢与空窗口）。行为规范 commands-and-config §3 / window-and-sessions §5；
// 设计 docs/impl/trees-and-zero-based-numbering.md（编号与参数规则）、
// docs/impl/sessions-name-window.md（名称回退链）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { WindowHost, WindowHostOptions } from '../helpers/acceptance-host.js'
import type { FakeSession } from '../helpers/acceptance-context.js'

// 约定：`h.texts.at(-1)!` 的非空由紧邻上一行的 /sessions 回复断言保证。
import { NO_SESSIONS_TEXT, SESSIONS_USAGE_TEXT } from '../helpers/golden-texts.js'

async function host(options?: WindowHostOptions): Promise<WindowHost> {
  return createWindowHost(options)
}

/** 带 initial 事件的持久化会话（事件 seq 由 fake session 自动续编）。 */
function addSessionWithEvents(
  h: WindowHost,
  { id, cwd, events = [] }: { id: string; cwd: string; events?: Array<[string, unknown]> },
): FakeSession {
  const session = h.services.addSession({ id, cwd })
  for (const [type, data] of events) {
    session.append(type, data, { time: h.clock.now() + 1 })
  }
  return session
}

/** 无会话实体的快照行：open() 只回 {close}（无 read 面）→ 名称按缺失回退 cwd 目录名。 */
function addSnapshotOnly(h: WindowHost, { id, cwd }: { id: string; cwd: string }): void {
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
    assert.ok(h.agent)
    const currentId = h.agent.session.header.id
    const [message] = h.claimNext(h.agent)
    h.showMessage(h.agent, message) // 首条用户消息进 live 日志

    await h.inputText('/sessions')
    assert.deepEqual(h.texts.at(-1)!.split('\n'), [
      `* 0. hello · ${currentId} · ${h.dirs.startCwd}`,
      '  1. 终版标题 · a-titled · /w/t',
      '  2. 第一条 · b-prompt · /w/p',
      '  3. e · c-empty-log · /w/e',
      '  4. n · d-no-log · /w/n',
    ])
  } finally {
    await h.close()
  }
})

test('/sessions windows rows by 0-based global index; clamping, out-of-range error, empty windows and usage errors', async () => {
  const h = await host()
  try {
    // 12 个无日志会话（名称回退 cwd 目录名）；createdAt 同刻 → id 升序 = 全局序号（w01 = 0）
    for (let i = 1; i <= 12; i += 1) {
      const id = `w${String(i).padStart(2, '0')}`
      addSnapshotOnly(h, { id, cwd: `/w${i}` })
    }

    await h.inputText('/sessions')
    assert.deepEqual(h.texts.at(-1)!.split('\n'),
      Array.from({ length: 10 }, (_, i) =>
        `  ${i}. w${i + 1} · w${String(i + 1).padStart(2, '0')} · /w${i + 1}`))

    await h.inputText('/sessions -1')
    assert.equal(h.texts.at(-1)!.split('\n').length, 12)
    await h.inputText('/sessions 0 -1')
    assert.equal(h.texts.at(-1)!.split('\n').length, 12)

    await h.inputText('/sessions 2')
    assert.deepEqual(h.texts.at(-1)!.split('\n'), ['  0. w1 · w01 · /w1', '  1. w2 · w02 · /w2'])
    // + 号可省略也可写出
    await h.inputText('/sessions +2')
    assert.deepEqual(h.texts.at(-1)!.split('\n'), ['  0. w1 · w01 · /w1', '  1. w2 · w02 · /w2'])

    // 全局序号窗口：编号不因窗口重排（/sessions 3 5 = 编号 3..5 = w4..w6）
    await h.inputText('/sessions 3 5')
    assert.deepEqual(h.texts.at(-1)!.split('\n'), [
      '  3. w4 · w04 · /w4',
      '  4. w5 · w05 · /w5',
      '  5. w6 · w06 · /w6',
    ])

    // 与实际会话有交集：两端各自收拢到实际数量；编号 10、11 对应 w11、w12
    await h.inputText('/sessions 10 20')
    assert.deepEqual(h.texts.at(-1)!.split('\n'), [
      '  10. w11 · w11 · /w11',
      '  11. w12 · w12 · /w12',
    ])

    // 完全没有交集：回参数错误并提示有效编号，不显示任何行（-1 一律按无穷大处理）
    const OUT_OF_RANGE = '参数错误，无可显示内容，当前有效sessions编号为0-11。'
    await h.inputText('/sessions 20 30')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)
    await h.inputText('/sessions -1 -1')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)
    await h.inputText('/sessions 12 -1')
    assert.equal(h.texts.at(-1), OUT_OF_RANGE)

    // 数量 0 → 空窗口
    await h.inputText('/sessions 0')
    assert.equal(h.texts.at(-1), NO_SESSIONS_TEXT)

    // 没有任何会话时，再越界的范围也是“没有可恢复的会话。”，不报参数错误
    const emptyHost = await host()
    try {
      await emptyHost.inputText('/sessions 20 30')
      assert.deepEqual(emptyHost.texts, [NO_SESSIONS_TEXT])
    } finally {
      await emptyHost.close()
    }

    // 用法错误：结束 < 开始（-1 视为无穷大）、-1 以外的负数、非整数、超过两个参数
    for (const line of ['/sessions 3 2', '/sessions -1 5', '/sessions -2', '/sessions 1.5',
      '/sessions abc', '/sessions 1 2 3']) {
      await h.inputText(line)
      assert.equal(h.texts.at(-1), SESSIONS_USAGE_TEXT, line)
    }
  } finally {
    await h.close()
  }
})

test('/resume numeric targets use the 0-based global coordinates of the full sorted list', async () => {
  const h = await host()
  try {
    for (let i = 1; i <= 12; i += 1) {
      const id = `w${String(i).padStart(2, '0')}`
      addSnapshotOnly(h, { id, cwd: `/w${i}` })
    }

    // 编号 11 = 第 12 个会话（默认窗口之外，全局序号可达）
    await h.inputText('/resume 11')
    assert.ok(h.agent)
    assert.equal(h.texts.at(-1), '已恢复会话 w12。')
    assert.equal(h.agent.session.header.id, 'w12')

    // 越界仍是 not-found（原始参数回显）；12 个会话的编号是 0..11
    await h.inputText('/resume 13')
    assert.equal(h.texts.at(-1), '没有找到会话：13。')
    await h.inputText('/resume 12')
    assert.equal(h.texts.at(-1), '没有找到会话：12。')
  } finally {
    await h.close()
  }
})
