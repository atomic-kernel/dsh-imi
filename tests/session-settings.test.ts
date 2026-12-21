import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

import { createSessionController } from '../dist/src/session/index.js'
import { createDisplayPrefs } from '../dist/src/window/display-prefs.js'
import { PrefsStore } from '../dist/src/window/prefs.js'
import { makeAgent, makeCtx, makeHandle, makeOutput, tempDir } from './session-helpers.js'
import type { AgentFixture, ControllerDeps, CountedHandle, CtxOverrides, FakeAgent, FakeCtx, FakeOutput } from './session-helpers.js'
import type { HostContext } from '../src/host.js'
import type { SessionController } from '../src/session/controller.js'

interface SettingsEnvOptions {
  agent?: AgentFixture
  ctx?: CtxOverrides
  config?: ControllerDeps['config']
}

interface SettingsEnv {
  dir: string
  ctx: FakeCtx
  agent: FakeAgent
  handle: CountedHandle
  output: FakeOutput
  controller: SessionController
  prefsDir: string
}

async function makeEnv(t: TestContext, options: SettingsEnvOptions = {}): Promise<SettingsEnv> {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  mkdirSync(startCwd, { recursive: true })
  const agentFixture = options.agent ?? makeAgent({ id: 'active', cwd: startCwd })
  const agent = agentFixture.agent
  const handle = makeHandle(agent)
  const output = makeOutput()
  const ctx = makeCtx(options.ctx ?? {})
  ctx.agents = {
    create: async () => handle,
    resume: async () => handle,
  }
  const controller = createSessionController({
    ctx: ctx as unknown as HostContext, // 假宿主 ctx（见 session-helpers 的 FakeCtx）
    config: options.config ?? {},
    output: output as unknown as ControllerDeps['output'], // 假 output 缺 setOutputInterval
    dirs: { prefsDir: join(dir, 'prefs'), startCwd },
    now: () => 1000,
  })
  await controller.init()
  return { dir, ctx, agent, handle, output, controller, prefsDir: join(dir, 'prefs') }
}

test('display-prefs defaults, config widths, setter updates and frozen snapshot', () => {
  const display = createDisplayPrefs({
    argsLineWidth: 77,
    toolResultsLineWidth: 88,
    textResultsLineWidth: 99,
    separator: '',
    markdown: true,
  })
  // RenderPrefs 的展示项在类型上可选（snapshot() 实际总是齐全），下面以 ?. 读取。
  const first = display.snapshot()
  assert.equal(first.showTools?.pattern?.source, '.*')
  assert.equal(first.showTools?.maxArgLines, 1)
  assert.equal(first.showToolsResult?.maxResultLines, 3)
  assert.deepEqual({ ...first.showThinking }, { enabled: true, maxLines: 3, maxWidth: 80 })
  assert.deepEqual({ ...first.showCompactSummary }, { maxLines: 3 })
  assert.equal(first.showSubagentResult, true)
  assert.equal(first.argsLineWidth, 77)
  assert.equal(first.toolResultsLineWidth, 88)
  assert.equal(first.textResultsLineWidth, 99)
  assert.equal(first.separator, '')
  assert.equal(first.markdown, true)
  assert.equal(Object.isFrozen(first), true)

  display.setShowTools(/bash/, 3)
  display.setShowToolsResult(/error/, 5)
  display.setShowThinking(false, -1, 80)
  display.setShowCompactSummary(-1)
  display.setShowSubagentResult(false)
  const next = display.snapshot()
  assert.equal(next.showTools?.pattern?.source, 'bash')
  assert.equal(next.showTools?.maxArgLines, 3)
  assert.equal(next.showToolsResult?.pattern?.source, 'error')
  assert.equal(next.showToolsResult?.maxResultLines, 5)
  assert.deepEqual({ ...next.showThinking }, { enabled: false, maxLines: -1, maxWidth: 80 })
  assert.deepEqual({ ...next.showCompactSummary }, { maxLines: -1 })
  assert.equal(next.showSubagentResult, false)
  assert.equal(next.argsLineWidth, 77)
  assert.equal(next.markdown, true)
})

test('display-prefs falls back to format defaults for missing/invalid config', () => {
  const display = createDisplayPrefs({
    argsLineWidth: 0,
    toolResultsLineWidth: 1.5,
    // @ts-expect-error 故意传字符串宽度（类型是 number），验证回退默认值
    textResultsLineWidth: '10',
  })
  const snapshot = display.snapshot()
  assert.equal(snapshot.argsLineWidth, 150)
  assert.equal(snapshot.toolResultsLineWidth, 500)
  assert.equal(snapshot.textResultsLineWidth, 10000)
  assert.equal(snapshot.separator, '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎')
  assert.equal(snapshot.markdown, false)
})

test('display-prefs showThinking width falls back to 80 when missing or invalid', () => {
  const display = createDisplayPrefs()
  assert.deepEqual(display.persisted().showThinking, { enabled: true, maxLines: 3, maxWidth: 80 })

  // 旧版 window.json 缺 maxWidth 字段：取 80，其余字段照常应用。
  display.applyPersisted({ showThinking: { enabled: false, maxLines: 2 } })
  assert.deepEqual({ ...display.snapshot().showThinking }, { enabled: false, maxLines: 2, maxWidth: 80 })

  for (const maxWidth of [0, -1, 1.5, '80', null, Number.MAX_SAFE_INTEGER + 1]) {
    display.applyPersisted({ showThinking: { maxWidth } })
    assert.equal(display.snapshot().showThinking?.maxWidth, 80, String(maxWidth))
  }
  display.applyPersisted({ showThinking: { enabled: false, maxLines: -1, maxWidth: 1 } })
  assert.deepEqual({ ...display.snapshot().showThinking }, { enabled: false, maxLines: -1, maxWidth: 1 })

  // setter 收到非法宽度时同样回 80（其余字段不变）。
  display.setShowThinking(true, 3, 0)
  assert.deepEqual({ ...display.snapshot().showThinking }, { enabled: true, maxLines: 3, maxWidth: 80 })
})

test('show-thinking width round-trips through window.json', async (t) => {
  const env = await makeEnv(t)
  await env.controller.setShowThinking(false, 2, 70)
  const store = new PrefsStore(env.prefsDir)
  const persisted = await store.readWindow()
  assert.ok(persisted) // 上方已写入 window.json
  assert.deepEqual(persisted.showThinking, { enabled: false, maxLines: 2, maxWidth: 70 })

  const display = createDisplayPrefs()
  display.applyPersisted(persisted)
  assert.deepEqual({ ...display.snapshot().showThinking }, { enabled: false, maxLines: 2, maxWidth: 70 })

  // 旧文件缺字段或值非法：读回 80。
  for (const showThinking of [{ enabled: true, maxLines: 3 }, { enabled: true, maxLines: 3, maxWidth: 0 }, { enabled: true, maxLines: 3, maxWidth: '80' }]) {
    await store.writeWindow({ showThinking })
    const display = createDisplayPrefs()
    display.applyPersisted(await store.readWindow())
    assert.deepEqual({ ...display.snapshot().showThinking }, { enabled: true, maxLines: 3, maxWidth: 80 })
  }
})

test('/model idle applies route, drops unsupported effort, writes model only', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  env.ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [] } })
  env.ctx.llm.resolveCallConfig = async (config) => {
    if (config.reasoningEffort === 'high') {
      throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
    }
    return config
  }
  const result = await env.controller.setModel('new-p', 'new-m')
  assert.deepEqual(result, { code: 'ok', provider: 'new-p', model: 'new-m' })
  assert.deepEqual(env.agent.ops.selects, [{ provider: 'new-p', model: 'new-m' }])
  const store = new PrefsStore(env.prefsDir)
  assert.deepEqual((await store.readAll()).model, { provider: 'new-p', model: 'new-m' })
  assert.deepEqual((await store.readAll()).effort, undefined)
})

test('/model rejects running and invalid routes without writing prefs', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  env.agent.status = 'running'
  assert.deepEqual(await env.controller.setModel('p', 'm'), { code: 'running' })
  env.agent.status = 'idle'
  env.ctx.llm.resolveModelInfo = async () => { throw new Error('no adapter') }
  assert.deepEqual(await env.controller.setModel('bad', 'route'), {
    code: 'invalid', reason: 'no adapter',
  })
  assert.deepEqual(await new PrefsStore(env.prefsDir).readAll(), {
    model: undefined, effort: undefined, permission: undefined,
  })
})

test('/effort validates, applies to active session, writes effort pref', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  env.ctx.llm.resolveCallConfig = async () => ({})
  assert.deepEqual(await env.controller.setReasoning('low'), { code: 'ok', effort: 'low' })
  assert.deepEqual(env.agent.ops.selects.at(-1), {
    provider: 'p', model: 'm', reasoningEffort: 'low',
  })
  assert.equal((await new PrefsStore(env.prefsDir).readAll()).effort, 'low')

  env.ctx.llm.resolveCallConfig = async () => { throw new Error('bad effort') }
  assert.deepEqual(await env.controller.setReasoning('nope'), {
    code: 'invalid', value: 'nope',
  })
  assert.equal((await new PrefsStore(env.prefsDir).readAll()).effort, 'low')
})

test('/effort works while running (next step) and rejects missing route', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  env.agent.status = 'running'
  env.ctx.llm.resolveCallConfig = async () => ({})
  assert.deepEqual(await env.controller.setReasoning('medium'), { code: 'ok', effort: 'medium' })
  assert.equal(env.agent.ops.selects.at(-1)!.reasoningEffort, 'medium') // 上方 setReasoning 已 select

  // 无会话且无默认 route：/effort 返回 invalid。
  const other = await makeEnv(t, {
    ctx: { agentDefaultModel: { currentSelection: () => undefined } },
    config: {},
  })
  assert.deepEqual(await other.controller.setReasoning('high'), { code: 'invalid', value: 'high' })
})

test('/permission validates and applies immediately, writes pref', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  const setCalls: unknown[][] = []
  env.ctx.permissionPresets.set = (session, name) => setCalls.push([session, name])
  assert.deepEqual(await env.controller.setPermission('danger-full-access'), {
    code: 'ok', name: 'danger-full-access',
  })
  assert.equal(setCalls.length, 1)
  assert.equal((await new PrefsStore(env.prefsDir).readAll()).permission, 'danger-full-access')

  env.ctx.permissionPresets.resolve = () => { throw new Error('unknown preset') }
  assert.deepEqual(await env.controller.setPermission('nope'), {
    code: 'invalid', value: 'nope',
  })
  assert.equal((await new PrefsStore(env.prefsDir).readAll()).permission, 'danger-full-access')
})

test('settings errors during pref write do not change successful result', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  env.ctx.llm.resolveModelInfo = async () => ({})
  env.ctx.llm.resolveCallConfig = async () => ({})
  // 让 prefs 目录变成文件，触发写失败；命令仍成功。
  const { rmSync, writeFileSync } = await import('node:fs')
  rmSync(env.prefsDir, { recursive: true, force: true })
  writeFileSync(env.prefsDir, 'not a dir')
  assert.deepEqual(await env.controller.setReasoning('low'), { code: 'ok', effort: 'low' })
})

test('/model rechecks running after effort metadata await and applies nothing', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  env.ctx.llm.resolveModelInfo = async () => ({})
  env.ctx.llm.resolveCallConfig = async () => {
    env.agent.status = 'running'
    return {}
  }
  assert.deepEqual(await env.controller.setModel('next-p', 'next-m'), { code: 'running' })
  assert.equal(env.agent.ops.selects.length, 0)
  assert.deepEqual(await new PrefsStore(env.prefsDir).readAll(), {
    model: undefined, effort: undefined, permission: undefined,
  })
})

test('/model without a session validates and writes model pref only', async (t) => {
  const env = await makeEnv(t)
  env.ctx.llm.resolveModelInfo = async () => ({})
  assert.deepEqual(await env.controller.setModel('no-session-p', 'no-session-m'), {
    code: 'ok', provider: 'no-session-p', model: 'no-session-m',
  })
  assert.deepEqual(await new PrefsStore(env.prefsDir).readAll(), {
    model: { provider: 'no-session-p', model: 'no-session-m' },
    effort: undefined,
    permission: undefined,
  })
})

test('/model keeps supported current effort and does not rewrite effort.json', async (t) => {
  const env = await makeEnv(t)
  await env.controller.ensureSession()
  const effortFile = join(env.prefsDir, 'effort.json')
  const { writeFileSync, readFileSync } = await import('node:fs')
  writeFileSync(effortFile, JSON.stringify({ reasoningEffort: 'medium' }))
  env.ctx.llm.resolveModelInfo = async () => ({})
  env.ctx.llm.resolveCallConfig = async () => ({})
  assert.deepEqual(await env.controller.setModel('supported-p', 'supported-m'), {
    code: 'ok', provider: 'supported-p', model: 'supported-m',
  })
  assert.deepEqual(env.agent.ops.selects.at(-1), {
    provider: 'supported-p', model: 'supported-m', reasoningEffort: 'high',
  })
  assert.equal(readFileSync(effortFile, 'utf8'), JSON.stringify({ reasoningEffort: 'medium' }))
})
