import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createSessionController } from '../dist/session/index.js'
import { PrefsStore } from '../dist/window/prefs.js'
import { MruStore } from '../dist/window/mru.js'
import { makeAgent, makeCtx, makeHandle, makeOutput, markerPump, tempDir } from './session-helpers.mjs'

async function makeEnv(t, options = {}) {
  const dir = tempDir(t)
  const startCwd = options.startCwd ?? join(dir, 'work')
  mkdirSync(startCwd, { recursive: true })
  if (options.gitRoot) mkdirSync(join(startCwd, '.git'))

  const agentFixture = options.agent ?? makeAgent({ id: 'active', cwd: startCwd })
  const agent = agentFixture.agent ?? agentFixture
  const handle = options.handle ?? makeHandle(agent, { disposeFails: options.disposeFails })
  const resumeFixture = options.resumeAgent ?? makeAgent({ id: 'resumed', cwd: join(dir, 'resumed') })
  const resumeAgent = resumeFixture.agent ?? resumeFixture
  const resumeHandle = options.resumeHandle ?? makeHandle(resumeAgent)
  const events = []
  const output = options.output ?? makeOutput()

  const ctx = makeCtx({
    ...options.ctx,
    agents: {
      create: async (createOptions) => {
        events.push({ type: 'create', options: createOptions })
        if (options.createError) throw options.createError
        return handle
      },
      resume: async (resumeOptions) => {
        events.push({ type: 'resume', options: resumeOptions })
        if (options.resumeError) throw options.resumeError
        return resumeHandle
      },
      get: () => undefined,
    },
    ...(options.services ?? {}),
  })

  const prefsDir = join(dir, 'prefs')
  const controller = createSessionController({
    ctx,
    config: options.config ?? {},
    output,
    pushEvent: markerPump(output),
    presets: options.presets ?? null,
    dirs: {
      prefsDir,
      startCwd,
      mruFile: join(prefsDir, 'last-used.json'),
    },
    now: () => 1000,
  })

  return {
    dir,
    startCwd,
    prefsDir,
    ctx,
    output,
    events,
    agent,
    handle,
    resumeAgent,
    resumeHandle,
    controller,
  }
}

test('init seeds window from preferences and git-root cwd', async (t) => {
  const env = await makeEnv(t, { gitRoot: true })
  const prefs = new PrefsStore(env.prefsDir)
  await prefs.writeModel({ provider: 'pref-p', model: 'pref-m' })
  await prefs.writeEffort('low')
  await prefs.writePermission('danger-full-access')
  await env.controller.init()

  const fields = env.controller.statusFields()
  assert.equal(fields.hasSession, false)
  assert.equal(fields.cwd, env.startCwd)
  assert.equal(fields.nextCwd, env.startCwd)
  assert.deepEqual(fields.model, { provider: 'pref-p', model: 'pref-m' })
  assert.equal(fields.effort, 'low')
  assert.equal(fields.permission, 'danger-full-access')
  assert.equal(fields.running, false)
})

test('ensureSession creates with window settings, seeds permission, attaches, touches MRU', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.ctx.permissionPresets.set = () => env.events.push({ type: 'permission' })
  const attach = env.output.attachMainAgent
  env.output.attachMainAgent = (agent) => {
    env.events.push({ type: 'attach' })
    attach(agent)
  }

  const agent = await env.controller.ensureSession()
  assert.equal(agent, env.agent)
  const createEvent = env.events.find(event => event.type === 'create')
  assert.equal(createEvent.options.meta.cwd, env.startCwd)
  assert.equal(createEvent.options.agentOptions.provider, 'p')
  assert.equal(createEvent.options.agentOptions.model, 'm')
  assert.equal(createEvent.options.agentOptions.reasoningEffort, 'max')
  assert.deepEqual(env.events.filter(event => event.type !== 'create').map(event => event.type),
    ['permission', 'attach'])
  assert.equal(env.controller.statusFields().hasSession, true)
  assert.equal(env.controller.statusFields().sessionId, 'active')
  assert.deepEqual(await new MruStore(join(env.prefsDir, 'last-used.json')).read(), new Map([['active', 1000]]))
})

test('create failure throws fixed Chinese reason without active session', async (t) => {
  const env = await makeEnv(t, { createError: new Error('boom') })
  await env.controller.init()
  await assert.rejects(env.controller.ensureSession(), /会话不可用/)
  assert.equal(env.controller.statusFields().hasSession, false)
  assert.equal(env.output.calls.includes('attach'), false)
})

test('attach failure disposes created agent and clears active', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.output.attachMainAgent = () => { throw new Error('attach failed') }
  await assert.rejects(env.controller.ensureSession(), /会话不可用/)
  assert.equal(env.handle.disposed, 1)
  assert.equal(env.controller.statusFields().hasSession, false)
})

test('prepareNew running gate does not validate path or change state', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.agent.status = 'running'
  env.output.calls.length = 0
  const before = env.controller.statusFields()
  const result = await env.controller.prepareNew(join(env.dir, 'missing'))
  assert.deepEqual(result, { code: 'running' })
  assert.deepEqual(env.controller.statusFields(), before)
  assert.deepEqual(env.output.calls, [])
  assert.equal(env.handle.disposed, 0)
})

test('prepareNew invalid directory preserves active session', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  writeFileSync(join(env.dir, 'file.txt'), '')
  env.output.calls.length = 0
  const result = await env.controller.prepareNew(join(env.dir, 'file.txt'))
  assert.deepEqual(result, { code: 'invalid-dir', path: join(env.dir, 'file.txt') })
  assert.equal(env.controller.statusFields().hasSession, true)
  assert.deepEqual(env.output.calls, [])
})

test('prepareNew active session uses reset-first order, disposes, updates cwd and rereads prefs', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  const target = join(env.dir, 'target')
  mkdirSync(target)
  await new PrefsStore(env.prefsDir).writeModel({ provider: 'new-p', model: 'new-m' })
  env.output.calls.length = 0

  const result = await env.controller.prepareNew(target)
  assert.deepEqual(result, { code: 'ok', cwd: target })
  assert.deepEqual(env.output.calls, ['reset', 'begin', 'end'])
  assert.deepEqual(env.agent.ops.cancels, [{ kind: 'user' }])
  assert.equal(env.handle.disposed, 1)
  assert.equal(env.controller.statusFields().hasSession, false)
  assert.equal(env.controller.statusFields().cwd, target)
  assert.deepEqual(env.controller.statusFields().model, { provider: 'new-p', model: 'new-m' })
})

test('prepareNew without active session only updates cwd and prefs (no reset)', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  const target = join(env.dir, 'target')
  mkdirSync(target)
  const result = await env.controller.prepareNew(target)
  assert.deepEqual(result, { code: 'ok', cwd: target })
  assert.deepEqual(env.output.calls, [])
  assert.equal(env.controller.statusFields().cwd, target)
})

test('resume target=current short-circuits without precheck/reset', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.output.calls.length = 0
  const result = await env.controller.resume('active')
  assert.deepEqual(result, { code: 'same', id: 'active' })
  assert.deepEqual(env.output.calls, [])
  assert.equal(env.agent.ops.cancels.length, 0)
})

test('resume precheck failures preserve current session and never reset', async (t) => {
  for (const [name, expected] of [
    ['SessionPersistenceNotFoundError', { code: 'not-found', arg: 's2' }],
    ['SessionAlreadyOwnedError', { code: 'occupied', id: 's2' }],
    ['SessionPersistenceCorruptionError', { code: 'precheck-failed', reason: 'broken' }],
  ]) {
    const env = await makeEnv(t)
    await env.controller.init()
    await env.controller.ensureSession()
    env.ctx.sessionPersistence = {
      list: async () => [],
      open: async () => { throw Object.assign(new Error('broken'), { name }) },
    }
    env.output.calls.length = 0
    const result = await env.controller.resume('s2')
    assert.equal(result.code, expected.code)
    if (expected.arg !== undefined) assert.equal(result.arg, expected.arg)
    if (expected.id !== undefined) assert.equal(result.id, expected.id)
    assert.equal(env.controller.statusFields().hasSession, true)
    assert.deepEqual(env.output.calls, [])
    assert.equal(env.agent.ops.cancels.length, 0)
    assert.equal(env.handle.disposed, 0)
  }
})

test('resume numeric target list failure is precheck-failed and keeps current', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.ctx.sessionPersistence.list = async () => { throw new Error('list failed') }
  const result = await env.controller.resume('1')
  assert.equal(result.code, 'precheck-failed')
  assert.match(result.reason, /list failed/)
  assert.equal(env.controller.statusFields().hasSession, true)
})

test('resume numeric out-of-range uses the original argument for not-found', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.ctx.sessionPersistence.list = async () => [{ header: { id: 'only', createdAt: 1 } }]
  const result = await env.controller.resume('2')
  assert.deepEqual(result, { code: 'not-found', arg: '2' })
})

test('resume success runs buildAgentOptions before reset, replaces session, keeps prefs untouched', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  const modelPref = join(env.prefsDir, 'model.json')
  writeFileSync(modelPref, JSON.stringify({ provider: 'before', model: 'before' }))
  env.output.calls.length = 0
  env.ctx.llm.resolveCallConfig = async () => {
    env.output.calls.push('llm')
    return {}
  }
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  const result = await env.controller.resume('resumed')
  assert.equal(result.code, 'ok')
  assert.equal(result.id, 'resumed')
  assert.deepEqual(env.output.calls, ['llm', 'reset', 'begin', 'end', 'attach'])
  assert.equal(env.handle.disposed, 1)
  assert.equal(env.controller.statusFields().hasSession, true)
  assert.equal(env.controller.statusFields().sessionId, 'resumed')
  assert.equal(env.controller.statusFields().cwd, join(env.dir, 'resumed'))
  assert.equal(await (await import('node:fs/promises')).readFile(modelPref, 'utf8'),
    JSON.stringify({ provider: 'before', model: 'before' }))
})

test('resume load failure does not roll back: no active, cwd unchanged, interrupted flag', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.agent.status = 'running'
  const before = env.controller.statusFields()
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  env.ctx.agents.resume = async () => { throw new Error('load failed') }
  const result = await env.controller.resume('s2')
  assert.equal(result.code, 'load-failed')
  assert.equal(result.interrupted, true)
  assert.equal(result.error, 'load failed')
  assert.equal(env.controller.statusFields().hasSession, false)
  assert.equal(env.controller.statusFields().cwd, before.cwd)
  assert.equal(env.handle.disposed, 1)
})

test('resume attach failure disposes new agent, restores previous cwd, load-failed', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  const before = env.controller.statusFields()
  let attachCalls = 1
  env.output.attachMainAgent = () => {
    attachCalls += 1
    if (attachCalls > 1) throw new Error('attach failed')
  }
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  const result = await env.controller.resume('s2')
  assert.equal(result.code, 'load-failed')
  assert.equal(result.error, '会话不可用')
  assert.equal(env.controller.statusFields().hasSession, false)
  assert.equal(env.controller.statusFields().cwd, before.cwd)
  assert.equal(env.resumeHandle.disposed, 1)
})

test('release is idempotent and disposes active once', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  await env.controller.release()
  await env.controller.release()
  assert.equal(env.handle.disposed, 1)
  assert.equal(env.agent.ops.cancels.length, 1)
  assert.equal(env.controller.currentAgent(), null)
})

test('ensureSession drops unsupported effort from agentOptions', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.ctx.llm.resolveCallConfig = async () => {
    throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  }
  await env.controller.ensureSession()
  const createEvent = env.events.find(event => event.type === 'create')
  assert.equal(createEvent.options.agentOptions.provider, 'p')
  assert.equal(createEvent.options.agentOptions.model, 'm')
  assert.equal('reasoningEffort' in createEvent.options.agentOptions, false)
})

test('listSessions returns filtered/sorted items and maps read failure to error', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.ctx.sessionPersistence.list = async () => [
    { header: { id: 'sub', createdAt: 999, origin: 'subagent' } },
    { header: { id: 'a', createdAt: 1, cwd: '/a' } },
    { header: { id: 'b', createdAt: 2 } },
  ]
  assert.deepEqual(await env.controller.listSessions(), {
    code: 'ok',
    items: [
      { id: 'b', cwd: null, current: false },
      { id: 'a', cwd: '/a', current: false },
    ],
  })

  env.ctx.sessionPersistence.list = async () => { throw new Error('backend down') }
  assert.deepEqual(await env.controller.listSessions(), { code: 'error', reason: 'backend down' })
})

test('listSessions marks the active session current', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.ctx.sessionPersistence.list = async () => [
    { header: { id: 'active', createdAt: 1, cwd: env.startCwd } },
  ]
  const listed = await env.controller.listSessions()
  assert.equal(listed.items[0].current, true)
})

test('statusFields nulls unreadable active fields and keeps header cwd fallback', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.resumeAgent = null
  env.agent.model.current = () => { throw new Error('model read failed') }
  env.ctx.permissionPresets.current = () => { throw new Error('permission read failed') }
  Object.defineProperty(env.agent, 'status', {
    configurable: true,
    get() { throw new Error('status read failed') },
  })
  const fields = env.controller.statusFields()
  assert.equal(fields.hasSession, true)
  assert.equal(fields.model, null)
  assert.equal(fields.effort, null)
  assert.equal(fields.permission, null)
  assert.equal(fields.running, null)
  assert.equal(fields.cwd, env.startCwd)
  assert.equal(env.controller.isRunning(), true)
})

test('prepareNew reports dispose-failed warning but still advances best-effort', async (t) => {
  const env = await makeEnv(t, { disposeFails: true })
  await env.controller.init()
  await env.controller.ensureSession()
  const target = join(env.dir, 'target')
  mkdirSync(target)
  const result = await env.controller.prepareNew(target)
  assert.equal(result.code, 'ok')
  assert.deepEqual(result.warnings, ['dispose-failed'])
  assert.equal(env.controller.statusFields().hasSession, false)
  assert.equal(env.controller.statusFields().cwd, target)
})

test('resume not-found uses the original user argument', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.ctx.sessionPersistence.open = async () => {
    throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError' })
  }
  const result = await env.controller.resume('  missing-id  ')
  assert.deepEqual(result, { code: 'not-found', arg: '  missing-id  ' })
})

test('resume TOCTOU: post-precheck AlreadyOwned becomes load-failed, old disposed, no rollback', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  env.ctx.agents.resume = async () => {
    throw Object.assign(new Error('owned elsewhere'), { name: 'SessionAlreadyOwnedError' })
  }
  const result = await env.controller.resume('s2')
  assert.equal(result.code, 'load-failed')
  assert.equal(result.error, 'owned elsewhere')
  assert.equal('warnings' in result, false)
  assert.equal(result.interrupted, false)
  assert.equal(env.handle.disposed, 1)
  assert.equal(env.controller.statusFields().hasSession, false)
  // 旧 output 已 reset；新目标未 attach。
  assert.equal(env.output.calls.includes('reset'), true)
  assert.equal(env.output.calls.filter(call => call === 'attach').length, 1) // 仅首次 ensure
})

test('resume dispose failure continues load and reports dispose-failed warning', async (t) => {
  const env = await makeEnv(t, { disposeFails: true })
  await env.controller.init()
  await env.controller.ensureSession()
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  const result = await env.controller.resume('resumed')
  assert.equal(result.code, 'ok')
  assert.deepEqual(result.warnings, ['dispose-failed'])
  assert.equal(env.controller.statusFields().hasSession, true)
  assert.equal(env.controller.statusFields().sessionId, 'resumed')
})

test('resume success touches MRU; same does not touch MRU', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  const mruFile = join(env.prefsDir, 'last-used.json')
  const mru = new MruStore(mruFile)

  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  assert.equal((await env.controller.resume('active')).code, 'same')
  assert.deepEqual(await mru.read(), new Map([['active', 1000]]))

  assert.equal((await env.controller.resume('resumed')).code, 'ok')
  assert.deepEqual(await mru.read(), new Map([['active', 1000], ['resumed', 1000]]))
})

test('resume builds agentOptions before precheck and resets without an intervening await', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  const order = []
  env.ctx.llm.resolveCallConfig = async () => { order.push('llm'); return {} }
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => {
      order.push('open')
      return { close: async () => { order.push('close') } }
    },
  }
  const reset = env.output.resetOutputState
  env.output.resetOutputState = () => { order.push('reset'); reset() }
  await env.controller.resume('resumed')
  assert.deepEqual(order, ['llm', 'open', 'close', 'reset'])
})

test('ensureSession without a model route throws before create/attach', async (t) => {
  const env = await makeEnv(t, {
    ctx: { agentDefaultModel: { currentSelection: () => undefined } },
  })
  await env.controller.init()
  await assert.rejects(env.controller.ensureSession(), /会话不可用/)
  assert.equal(env.events.some(event => event.type === 'create'), false)
  assert.equal(env.output.calls.includes('attach'), false)
})

test('release never calls resetOutputState', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  await env.controller.ensureSession()
  env.output.calls.length = 0
  await env.controller.release()
  assert.deepEqual(env.output.calls, ['begin', 'end'])
  assert.equal(env.handle.disposed, 1)
})

test('resume dispose failure still reports warnings on subsequent load failure', async (t) => {
  const env = await makeEnv(t, { disposeFails: true, resumeError: new Error('target unreadable') })
  await env.controller.init()
  await env.controller.ensureSession()
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({ close: async () => {} }),
  }
  const result = await env.controller.resume('s2')
  assert.equal(result.code, 'load-failed')
  assert.deepEqual(result.warnings, ['dispose-failed'])
})

test('ensureSession permission-set failure only logs and still attaches', async (t) => {
  const env = await makeEnv(t)
  await env.controller.init()
  env.ctx.permissionPresets.set = () => { throw new Error('preset rejected') }
  const agent = await env.controller.ensureSession()
  assert.equal(agent, env.agent)
  assert.equal(env.output.calls.includes('attach'), true)
  assert.ok(env.ctx.warnings.some(message => /seed permission failed/.test(message)))
})

test('ensureSession passes the preset choice and setup hook to agents.create', async (t) => {
  const calls = { mounted: [], reloads: 0 }
  const presets = {
    async reload() { calls.reloads += 1 },
    async createOptions() {
      return {
        agentPreset: 'standard',
        setup: async (agentCtx) => { calls.mounted.push(agentCtx) },
      }
    },
    async resumeOptions() { return {} },
  }
  const env = await makeEnv(t, { presets })
  await env.controller.init()
  await env.controller.ensureSession()
  const createEvent = env.events.find(event => event.type === 'create')
  assert.equal(createEvent.options.meta.agentPreset, 'standard')
  assert.equal(typeof createEvent.options.setup, 'function')
  await createEvent.options.setup({ tag: 'created' })
  assert.deepEqual(calls.mounted, [{ tag: 'created' }])
  assert.equal(calls.reloads, 1)
})

test('resume passes the recorded preset setup hook to agents.resume', async (t) => {
  const calls = { requested: [], mounted: [] }
  const presets = {
    async reload() {},
    async createOptions() { return {} },
    async resumeOptions(id) {
      calls.requested.push(id)
      return { setup: async (agentCtx) => { calls.mounted.push(agentCtx) } }
    },
  }
  const env = await makeEnv(t, { presets })
  await env.controller.init()
  await env.controller.ensureSession()
  env.ctx.sessionPersistence = {
    list: async () => [],
    open: async () => ({
      header: { agentPreset: 'minimal' },
      read: async () => ({ events: [] }),
      close: async () => {},
    }),
  }
  const result = await env.controller.resume('resumed')
  assert.equal(result.code, 'ok')
  assert.deepEqual(calls.requested, ['resumed'])
  const resumeEvent = env.events.find(event => event.type === 'resume')
  assert.equal(typeof resumeEvent.options.setup, 'function')
  await resumeEvent.options.setup({ tag: 'resumed' })
  assert.deepEqual(calls.mounted, [{ tag: 'resumed' }])
})
