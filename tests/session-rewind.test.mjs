// session controller 的 rewind/fork/tree-list/tree 方法单测（fake ctx，仿
// session-controller.test.mjs 的 makeEnv 模式）：create options 精确形状、
// create-first 切换序、失败路径、家族树构建与跨分支行寻址。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createSessionController } from '../dist/session/index.js'
import { MruStore } from '../dist/window/mru.js'
import { renderTreeText, resolveTreeWindow, parseTreeWindowSpec } from '../dist/session/family.js'
import { makeCtx, makeOutput, tempDir } from './session-helpers.mjs'

// ---------------------------------------------------------------- 事件与家族构造

function builder() {
  const events = []
  const add = (type, data = {}) => {
    events.push({ type, seq: events.length, time: 1000 + events.length, data })
    return events[events.length - 1]
  }
  return {
    events,
    add,
    turnStart: (turn = 1) => add('turn/start', { turn }),
    turnEnd: (turn = 1) => add('turn/end', { turn, reason: { kind: 'completed' } }),
    stepStart: (turn = 1, step = 1) => add('step/start', { turn, step }),
    stepEnd: (turn = 1, step = 1) => add('step/end', { turn, step }),
    user: text => add('user/message', {
      id: `m${events.length}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
    }),
    assistant: (text, { content } = {}) => add('assistant/message', {
      turn: 1, step: 1, message: { role: 'assistant', content: content ?? [{ type: 'text', text }] },
    }),
    preset: id => add('agent-preset/selected', { agentPreset: id }),
  }
}

/** 复制父前缀 + 标记 + 自有事件（宿主 markedSeed 形状；seq 重排为下标）。 */
function seedChild(parentEvents, ownEvents) {
  const events = [
    ...parentEvents.map(event => ({ ...event })),
    { type: 'session/end-seed', seq: -1, time: parentEvents.at(-1)?.time ?? 1000, data: { inherited: true } },
    ...ownEvents.map(event => ({ ...event })),
  ]
  return { events: events.map((event, index) => ({ ...event, seq: index })), cut: parentEvents.length }
}

/** 需求 §3 的树示例家族：root + b7e4f21c + c9f2a05e（当前）。 */
const EXAMPLE_IDS = {
  root: 'a3f8c2d1-1111-1111-1111-111111111111',
  b1: 'b7e4f21c-2222-2222-2222-222222222222',
  c9: 'c9f2a05e-3333-3333-3333-333333333333',
}

function exampleLogs() {
  const root = builder()
  root.turnStart(1)
  root.stepStart(1, 1)
  root.user('帮我看看 README 里的命令有没有过时')
  root.assistant('我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到')
  root.stepEnd(1, 1)
  root.turnEnd(1)

  const b1 = builder()
  b1.turnStart(1)
  b1.stepStart(1, 1)
  b1.user('只改 README，别动 CHANGELOG')
  b1.assistant('已删除 README 中 /whoami 和 /stop 的引用')
  b1.stepEnd(1, 1)
  b1.turnEnd(1)

  const c9 = builder()
  c9.turnStart(1)
  c9.stepStart(1, 1)
  c9.user('把过时的命令从文档里全删掉')
  c9.assistant('已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处')
  c9.stepEnd(1, 1)
  c9.turnEnd(1)
  c9.turnStart(2)
  c9.stepStart(2, 1)
  c9.user('再提交一下')

  return { root, b1, c9, branchB1: seedChild(root.events, b1.events), branchC9: seedChild(root.events, c9.events) }
}

// ---------------------------------------------------------------- fake 环境

function makeAgent({ id, cwd, events = [], inheritedEventCount = 0, header = {}, selection = { provider: 'p', model: 'm', reasoningEffort: 'high' } } = {}) {
  const ops = { selects: [], cancels: [], clears: [], status: 'idle' }
  const session = {
    id,
    header: { id, cwd, ...header },
    events,
    inheritedEventCount,
  }
  const agent = {
    id,
    ops,
    session,
    get status() { return ops.status },
    set status(value) { ops.status = value },
    model: {
      current() { return { ...selection } },
      select(next) { ops.selects.push({ ...next }); selection = { ...selection, ...next } },
    },
    cancel(cause) { ops.cancels.push(cause) },
    steer() {},
    followup() {},
    inbox: { clear() { ops.clears.push(true) } },
  }
  return { agent, session, ops }
}

/**
 * @param {object} options
 * - options.persisted: Map<id, {events, cut, header}>（持久化会话；驱动 list/open）
 * - options.initial: 传给首个 agents.create 的注入（id/events/cut/header/selection）
 * - options.createError: 子会话创建抛错
 * - options.attachFails: attachMainAgent 抛错
 * - options.presets: preset controller stub
 * - options.listError: list() 抛错
 * - options.openError: open() 抛错
 */
async function makeEnv(t, options = {}) {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  mkdirSync(startCwd, { recursive: true })
  const warnings = []
  const output = makeOutput()
  if (options.attachFails === true) {
    let attaches = 0
    const attach = output.attachMainAgent
    output.attachMainAgent = agent => {
      attaches += 1
      if (attaches > 1) throw new Error('attach failed')
      attach(agent)
    }
  }
  let clockNow = 5000
  const nextTime = () => { clockNow += 1; return clockNow }

  const persisted = options.persisted ?? new Map()
  const state = {
    createCalls: [],
    disposed: [],
    setupCalls: [],
    initialId: null,
  }

  function childFromOptions(createOptions) {
    const id = createOptions.sessionId
    const seed = Array.isArray(createOptions.seed) ? createOptions.seed.map(event => ({ ...event })) : []
    return makeAgent({
      id,
      cwd: createOptions.meta?.cwd,
      events: seed,
      inheritedEventCount: createOptions.inheritedEventCount ?? 0,
      header: {
        parentSession: createOptions.meta?.parentSession,
        agentPreset: createOptions.meta?.agentPreset,
        createdAt: nextTime(),
      },
      selection: {
        provider: createOptions.agentOptions?.provider,
        model: createOptions.agentOptions?.model,
        reasoningEffort: createOptions.agentOptions?.reasoningEffort,
      },
    })
  }

  const ctx = makeCtx({
    agents: {
      async create(createOptions) {
        const isFirst = state.createCalls.length === 0
        state.createCalls.push({ ...createOptions })
        if (options.createError !== undefined && !isFirst) throw options.createError
        const fixture = isFirst && options.initial !== undefined
          ? makeAgent({ id: state.initialId ?? createOptions.sessionId, cwd: startCwd, ...options.initial })
          : childFromOptions(createOptions)
        if (isFirst) state.initialId = fixture.agent.id
        if (typeof createOptions.setup === 'function') {
          state.setupCalls.push(createOptions.sessionId)
          await createOptions.setup({}, fixture.agent)
        }
        return {
          agent: fixture.agent,
          async dispose() { state.disposed.push(fixture.agent.id) },
        }
      },
      async resume() { throw new Error('not configured') },
      get: () => undefined,
    },
    sessionPersistence: {
      async list() {
        if (options.listError !== undefined) throw options.listError
        return [...persisted.entries()].map(([id, entry]) => ({
          header: {
            id,
            cwd: entry.header?.cwd,
            createdAt: entry.header?.createdAt ?? 100,
            parentSession: entry.header?.parentSession,
            agentPreset: entry.header?.agentPreset,
            origin: entry.header?.origin,
            delegationDepth: entry.header?.delegationDepth,
          },
        }))
      },
      async open(id) {
        if (options.openError !== undefined) throw options.openError
        const entry = persisted.get(id)
        if (entry === undefined) {
          throw Object.assign(new Error(`session not found: ${id}`), { name: 'SessionPersistenceNotFoundError' })
        }
        return {
          header: { ...entry.header, id, cwd: entry.header?.cwd },
          inheritedEventCount: entry.cut,
          async read() { return { events: entry.events.map(event => ({ ...event })) } },
          async close() {},
        }
      },
    },
    ...options.ctx,
  })
  ctx.warnings = warnings
  ctx.logger.warn = message => warnings.push(String(message))

  const prefsDir = join(dir, 'prefs')
  const controller = createSessionController({
    ctx,
    config: options.config ?? {},
    output,
    presets: options.presets ?? null,
    dirs: { prefsDir, startCwd, mruFile: join(prefsDir, 'last-used.json') },
    now: () => 1000,
  })
  await controller.init()
  if (options.ensure !== false) {
    if (options.initial !== undefined) state.initialId = options.initial.id ?? null
    await controller.ensureSession()
  }
  return { controller, ctx, output, state, warnings, prefsDir, startCwd, persisted }
}

// ---------------------------------------------------------------- rewind

test('rewind(n) creates the branch with the exact seed contract and switches', async (t) => {
  const presetMounts = []
  const env = await makeEnv(t, {
    presets: {
      list: () => [],
      current: () => 'standard',
      available: () => true,
      select: async () => ({ code: 'ok' }),
      seededCreateOptions: async recorded => ({
        agentPreset: recorded,
        setup: async () => { presetMounts.push(recorded) },
      }),
    },
  })
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.preset('minimal')
  conversation.turnStart(2); conversation.stepStart(2, 1); conversation.user('second')
  conversation.assistant('a2'); conversation.stepEnd(2, 1); conversation.turnEnd(2)
  const active = env.controller.currentAgent()
  active.session.events.push(...conversation.events)
  const sourceId = env.controller.statusFields().sessionId
  env.output.calls.length = 0
  const permissionSets = []
  env.ctx.permissionPresets.set = (session, name) => { permissionSets.push([session?.header?.id, name]) }

  const result = await env.controller.rewind(1)
  assert.equal(result.code, 'ok')
  assert.equal(result.receipt, 'message')
  assert.equal(result.restoreText, 'second')
  assert.equal(typeof result.id, 'string')

  const create = env.state.createCalls.at(-1)
  assert.equal(create.sessionId, result.id)
  // 候选 'second'（turn 2，seq 8）：切口 = turn/start(7) − 1 = 6（含 preset 事件）
  assert.equal(create.inheritedEventCount, 7)
  assert.deepEqual(create.seed.slice(0, 7).map(event => event.seq), [0, 1, 2, 3, 4, 5, 6])
  assert.equal(create.seed[7].type, 'session/end-seed')
  assert.deepEqual(create.seed[7].data, { inherited: true })
  assert.equal(create.seed.length, 8) // u 行切口：无 turn/end 闭合
  assert.deepEqual(create.meta, {
    cwd: env.startCwd,
    parentSession: sourceId,
    isSeeded: true,
    agentPreset: 'minimal',
  })
  assert.deepEqual(create.agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'max' })

  // setup 顺序：select → inbox.clear → preset mount
  const newAgent = env.controller.currentAgent()
  assert.notEqual(newAgent, active)
  assert.deepEqual(newAgent.ops.selects, [{ provider: 'p', model: 'm', reasoningEffort: 'max' }])
  assert.deepEqual(newAgent.ops.clears, [true])
  assert.deepEqual(presetMounts, ['minimal'])

  // 切换段：reset + attach；旧会话 cancel + dispose；新分支应用窗口 permissionPreset；MRU 记新 id
  assert.deepEqual(env.output.calls, ['reset', 'attach'])
  assert.deepEqual(active.ops.cancels, [{ kind: 'user' }])
  assert.deepEqual(env.state.disposed, [sourceId])
  assert.deepEqual(permissionSets, [[result.id, 'workspace-write']])
  const fields = env.controller.statusFields()
  assert.equal(fields.hasSession, true)
  assert.equal(fields.sessionId, result.id)
  assert.deepEqual(await new MruStore(join(env.prefsDir, 'last-used.json')).read(),
    new Map([[sourceId, 1000], [result.id, 1000]]))
})

test('rewind create failure keeps the old session untouched', async (t) => {
  const env = await makeEnv(t, { createError: new Error('seed rejected') })
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.turnStart(2); conversation.stepStart(2, 1); conversation.user('second')
  conversation.turnEnd(2)
  env.controller.currentAgent().session.events.push(...conversation.events)
  const before = env.controller.statusFields()
  env.output.calls.length = 0

  const result = await env.controller.rewind(1)
  assert.deepEqual(result, { code: 'create-failed', reason: 'seed rejected' })
  assert.deepEqual(env.controller.statusFields(), before)
  assert.deepEqual(env.output.calls, [])
})

test('rewind attach failure disposes the branch and leaves no session', async (t) => {
  const env = await makeEnv(t, { attachFails: true })
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.turnStart(2); conversation.stepStart(2, 1); conversation.user('second')
  conversation.turnEnd(2)
  env.controller.currentAgent().session.events.push(...conversation.events)

  const result = await env.controller.rewind(1)
  assert.equal(result.code, 'create-failed')
  assert.equal(env.controller.statusFields().hasSession, false)
})

test('rewind gates: no session, running, out-of-range', async (t) => {
  const env = await makeEnv(t, { ensure: false })
  assert.deepEqual(await env.controller.rewind(1), { code: 'no-session' })

  const env2 = await makeEnv(t)
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  env2.controller.currentAgent().session.events.push(...conversation.events)
  env2.controller.currentAgent().status = 'running'
  assert.deepEqual(await env2.controller.rewind(1), { code: 'running' })
  env2.controller.currentAgent().status = 'idle'
  assert.deepEqual(await env2.controller.rewind(9), { code: 'not-found', arg: '9' })
})

test('listRewind returns newest-first previews with the more flag', async (t) => {
  const env = await makeEnv(t)
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  for (let i = 2; i <= 12; i++) {
    conversation.turnStart(i); conversation.stepStart(i, 1); conversation.user(`msg ${i}`)
    conversation.stepEnd(i, 1); conversation.turnEnd(i)
  }
  env.controller.currentAgent().session.events.push(...conversation.events)
  const result = await env.controller.listRewind()
  assert.equal(result.code, 'ok')
  assert.equal(result.items.length, 10)
  assert.equal(result.items[0], 'msg 12')
  assert.equal(result.more, true)

  const env2 = await makeEnv(t, { ensure: false })
  assert.deepEqual(await env2.controller.listRewind(), { code: 'no-session' })
})

// ---------------------------------------------------------------- fork

test('forkSession copies the whole log, disposes the handle, never switches', async (t) => {
  const presetMounts = []
  const env = await makeEnv(t, {
    presets: {
      list: () => [],
      current: () => 'standard',
      available: () => true,
      select: async () => ({ code: 'ok' }),
      seededCreateOptions: async recorded => ({
        agentPreset: recorded,
        setup: async () => { presetMounts.push(recorded) },
      }),
    },
  })
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.preset('cordis')
  const sourceId = env.controller.statusFields().sessionId
  const active = env.controller.currentAgent()
  active.session.events.push(...conversation.events)
  env.output.calls.length = 0

  const result = await env.controller.forkSession()
  assert.equal(result.code, 'ok')
  assert.equal(typeof result.id, 'string')

  const create = env.state.createCalls.at(-1)
  assert.equal(create.sessionId, result.id)
  // 全量拷贝：日志 7 条事件（含 agent-preset/selected）+ 标记
  assert.equal(create.inheritedEventCount, 7)
  assert.equal(create.seed.length, 8)
  assert.deepEqual(create.meta, {
    cwd: env.startCwd,
    parentSession: sourceId,
    isSeeded: true,
    agentPreset: 'cordis',
  })

  // 立即释放句柄；不切换前台（无 reset/attach）、不动 cwd、不 touch MRU
  assert.deepEqual(env.state.disposed, [result.id])
  assert.deepEqual(env.output.calls, [])
  assert.equal(env.controller.currentAgent(), active)
  assert.equal(env.controller.statusFields().sessionId, sourceId)
  assert.deepEqual(await new MruStore(join(env.prefsDir, 'last-used.json')).read(),
    new Map([[sourceId, 1000]]))

  // setup：只挂 preset（不 select、不清 inbox）
  const childFixtureAgent = env.state.setupCalls.length
  assert.equal(childFixtureAgent >= 1, true)
  assert.deepEqual(presetMounts, ['cordis'])
})

test('fork create failure returns create-failed without touching the current session', async (t) => {
  const env = await makeEnv(t, { createError: new Error('nope') })
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  env.controller.currentAgent().session.events.push(...conversation.events)
  const result = await env.controller.forkSession()
  assert.deepEqual(result, { code: 'create-failed', reason: 'nope' })
  assert.equal(env.controller.statusFields().hasSession, true)
})

// ---------------------------------------------------------------- tree-list / tree

async function makeTreeEnv(t, { includeCurrentInList = true } = {}) {
  const { root, branchB1, branchC9 } = exampleLogs()
  const persisted = new Map()
  if (includeCurrentInList) {
    persisted.set(EXAMPLE_IDS.c9, {
      events: branchC9.events,
      cut: branchC9.cut,
      header: { cwd: '~/code/dsh-imi', createdAt: 300, parentSession: EXAMPLE_IDS.root },
    })
  }
  persisted.set(EXAMPLE_IDS.b1, {
    events: branchB1.events,
    cut: branchB1.cut,
    header: { cwd: '~/code/dsh-imi', createdAt: 200, parentSession: EXAMPLE_IDS.root },
  })
  persisted.set(EXAMPLE_IDS.root, {
    events: root.events,
    cut: 0,
    header: { cwd: '~/code/dsh-imi', createdAt: 100 },
  })
  const env = await makeEnv(t, {
    persisted,
    initial: {
      id: EXAMPLE_IDS.c9,
      events: branchC9.events.map(event => ({ ...event })),
      inheritedEventCount: branchC9.cut,
      header: { cwd: '~/code/dsh-imi', createdAt: 300, parentSession: EXAMPLE_IDS.root },
    },
  })
  return { env, root, branchB1, branchC9 }
}

test('treeList renders the requirement example through the controller (abs 0 -1)', async (t) => {
  const { env } = await makeTreeEnv(t)
  const result = await env.controller.treeList(parseTreeWindowSpec('abs 0 -1'))
  assert.equal(result.code, 'ok')
  const tree = result.tree
  const window = resolveTreeWindow({ mode: 'abs', from: 0, to: 'end' }, tree.currentLine, tree.totalRows)
  const text = renderTreeText(tree, window, {
    header: count => `会话树（${count} 个会话）：`,
    noBody: '（无正文）',
    currentMark: '· 当前',
    cursor: '◀',
  })
  assert.equal(text, [
    '会话树（3 个会话）：',
    '    a3f8c2d1 · ~/code/dsh-imi',
    '      1  u 帮我看看 README 里的命令有没有过时',
    '      2  a 我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到',
    '      ├ 分支 b7e4f21c（从 #2 后分叉）',
    '        3  u 只改 README，别动 CHANGELOG',
    '        4  a 已删除 README 中 /whoami 和 /stop 的引用',
    '      └ 分支 c9f2a05e（从 #2 后分叉）· 当前',
    '        5  u 把过时的命令从文档里全删掉',
    '        6  a 已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处',
    '        7  u 再提交一下 ◀',
  ].join('\n'))
})

test('treeList falls back to the live overlay when the current session is unlisted', async (t) => {
  const { env } = await makeTreeEnv(t, { includeCurrentInList: false })
  const result = await env.controller.treeList(parseTreeWindowSpec(''))
  assert.equal(result.code, 'ok')
  assert.equal(result.tree.count, 3)
  assert.equal(result.tree.totalRows, 7)
})

test('treeList: family over 24 sessions errors with the count; read failures error', async (t) => {
  // root + 24 个子分支 + 当前（root 的子）：家族 26 个 → 超限
  const persisted = new Map()
  persisted.set('root', { events: [], cut: 0, header: { cwd: '/w', createdAt: 0 } })
  for (let i = 1; i <= 24; i++) {
    persisted.set(`s-${String(i).padStart(2, '0')}`, {
      events: [], cut: 0, header: { cwd: '/w', createdAt: i, parentSession: 'root' },
    })
  }
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  const activeAgent = makeAgent({
    id: 'live-1', cwd: '/w', events: conversation.events,
    header: { parentSession: 'root' },
  })
  const env = await makeEnv(t, { persisted, ensure: false })
  env.ctx.agents.create = async () => ({ agent: activeAgent.agent, async dispose() {} })
  await env.controller.ensureSession()
  const result = await env.controller.treeList(parseTreeWindowSpec('abs 0 -1'))
  assert.deepEqual(result, { code: 'family-too-large', count: 26 })

  const { env: env2 } = await makeTreeEnv(t)
  env2.ctx.sessionPersistence.open = async () => { throw new Error('read boom') }
  const result2 = await env2.controller.treeList(parseTreeWindowSpec('abs 0 -1'))
  assert.deepEqual(result2, { code: 'error', reason: 'read boom' })
})

test('treeRewind: cross-branch u row forks from that branch log with restoreText', async (t) => {
  const { env, branchB1 } = await makeTreeEnv(t)
  const result = await env.controller.treeRewind(3)
  assert.equal(result.code, 'ok')
  assert.equal(result.receipt, 'message')
  assert.equal(result.restoreText, '只改 README，别动 CHANGELOG')

  const create = env.state.createCalls.at(-1)
  assert.equal(create.meta.parentSession, EXAMPLE_IDS.b1)
  // 切口在 b1 的自有首轮 turn/start 之前（seq 7）→ boundary 6（含 root 前缀 + b1 标记）
  assert.equal(create.inheritedEventCount, 7)
  assert.equal(create.seed[6].type, 'session/end-seed')
  assert.equal(create.seed[7].type, 'session/end-seed')
  assert.equal(create.seed.length, 8)
  assert.equal(env.controller.statusFields().sessionId, result.id)
})

test('treeRewind: assistant row keeps the whole step and closes with a forked turn/end', async (t) => {
  const { env } = await makeTreeEnv(t)
  const result = await env.controller.treeRewind(4)
  assert.equal(result.code, 'ok')
  assert.equal(result.receipt, 'reply')
  assert.equal(result.restoreText, undefined)

  const create = env.state.createCalls.at(-1)
  assert.equal(create.meta.parentSession, EXAMPLE_IDS.b1)
  assert.equal(create.inheritedEventCount, 12)
  assert.equal(create.seed.length, 14)
  assert.equal(create.seed[12].type, 'session/end-seed')
  const closer = create.seed[13]
  assert.equal(closer.type, 'turn/end')
  assert.deepEqual(closer.data, { turn: 1, reason: { kind: 'forked' } })
})

test('treeRewind: the root first-turn u row is refused; out-of-range rows are not found', async (t) => {
  const { env } = await makeTreeEnv(t)
  assert.deepEqual(await env.controller.treeRewind(1), { code: 'first-message' })
  assert.deepEqual(await env.controller.treeRewind(99), { code: 'not-found', arg: '99' })
  const env2 = await makeEnv(t, { ensure: false })
  assert.deepEqual(await env2.controller.treeRewind(1), { code: 'no-session' })
})

test('treeRewind: too-large family maps to not-found; running gate first', async (t) => {
  const persisted = new Map()
  persisted.set('root', { events: [], cut: 0, header: { cwd: '/w', createdAt: 0 } })
  for (let i = 1; i <= 24; i++) {
    persisted.set(`s-${String(i).padStart(2, '0')}`, {
      events: [], cut: 0, header: { cwd: '/w', createdAt: i, parentSession: 'root' },
    })
  }
  const conversation = builder()
  conversation.turnStart(1); conversation.stepStart(1, 1); conversation.user('first')
  const activeAgent = makeAgent({
    id: 'live-1', cwd: '/w', events: conversation.events,
    header: { parentSession: 'root' },
  })
  const env = await makeEnv(t, { persisted, ensure: false })
  env.ctx.agents.create = async () => ({ agent: activeAgent.agent, async dispose() {} })
  await env.controller.ensureSession()
  assert.deepEqual(await env.controller.treeRewind(1), { code: 'not-found', arg: '1' })

  activeAgent.ops.status = 'running'
  assert.deepEqual(await env.controller.treeRewind(1), { code: 'running' })
})
