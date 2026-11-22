import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PRESET_PATCH_MODULE,
  applyRowPatches,
  createPresetController,
  readPresetPatches,
} from '../src/presets/index.mjs'
import { DEFINITIONS } from '../src/presets/definitions.mjs'
import { PrefsStore } from '../src/window/prefs.mjs'

function entry(config, { name = PRESET_PATCH_MODULE, disabled = false } = {}) {
  return { options: { name, config }, disabled }
}

function loader(entries) {
  return { entries: () => entries }
}

function logger() {
  const warnings = []
  return { warnings, warn: message => warnings.push(String(message)) }
}

function fakeCtx({ registry, entries = [], turn = { openTurnStartSeq: null, lastTurn: 0 } } = {}) {
  const effects = []
  const ctx = {
    agentPresets: registry,
    loader: loader(entries),
    agents: { turnBoundaryOf: () => turn },
    effect: (fn) => { effects.push(fn()); return effects.at(-1) },
    extend: () => ({ get: () => registry }),
  }
  return { ctx, effects }
}

function registryDouble(overrides = {}) {
  const calls = { register: [], mount: [], select: [] }
  const base = {
    defaultId: 'standard',
    async list() { return [] },
    async register(definition) {
      calls.register.push(definition)
      return async () => {}
    },
    async resolve(id) { return { id } },
    async mount(ctx, id) {
      calls.mount.push({ ctx, id })
      return { id }
    },
    async select(agent, id) {
      calls.select.push({ agent, id })
      return id
    },
    presetForSession() { return null },
  }
  return { registry: { ...base, ...overrides }, calls }
}

test('readPresetPatches merges rows, skips disabled/foreign, and warns invalid rows', () => {
  const log = logger()
  const patches = readPresetPatches(loader([
    entry({ preset: 'standard', config: { persona: { prefix: 'one' } } }),
    entry({ preset: 'standard', config: { 'compaction-basic': { maxTokens: 1 } } }),
    entry({ preset: 'standard', config: { persona: { prefix: 'two' } } }),
    entry({ preset: 'standard', config: { persona: { prefix: 'ignored' } } }, { disabled: true }),
    entry({ preset: 'standard' }),
    entry({ preset: 'standard', config: { x: 1 } }, { name: '@some/other/module' }),
  ]), log.warn)

  assert.deepEqual([...patches.keys()], ['standard'])
  assert.equal(patches.get('standard').get('persona').prefix, 'two')
  assert.equal(patches.get('standard').get('compaction-basic').maxTokens, 1)
  assert.equal(log.warnings.length, 1)
  assert.match(log.warnings[0], /without `preset` and a `config` map/u)
})

test('applyRowPatches replaces nested group row config wholesale and warns unknown ids', () => {
  const log = logger()
  const definition = {
    id: 'standard',
    plugins: [
      { id: 'persona', name: 'persona', config: { prefix: 'old' } },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        config: [{ id: 'compaction-basic', name: 'compaction-basic', config: { old: true } }],
      },
    ],
  }
  const patched = applyRowPatches(definition, new Map([
    ['persona', { prefix: 'new' }],
    ['compaction-basic', { maxTokens: 131072 }],
    ['missing', { x: 1 }],
  ]), log.warn)

  assert.deepEqual(patched.plugins[0].config, { prefix: 'new' })
  assert.deepEqual(patched.plugins[1].config[0].config, { maxTokens: 131072 })
  assert.deepEqual(definition.plugins[0].config, { prefix: 'old' })
  assert.equal(log.warnings.length, 1)
  assert.match(log.warnings[0], /"missing".*"standard"/u)
})

test('prefs store reads/writes agent-preset.json and tolerates corruption', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-prefs-'))
  try {
    const store = new PrefsStore(dir)
    await store.writePreset('minimal')
    assert.equal(await store.readPreset(), 'minimal')
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'agent-preset.json'), 'utf8')), { preset: 'minimal' })

    await writeFile(join(dir, 'agent-preset.json'), '{nope', 'utf8')
    assert.equal(await store.readPreset(), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('init registers official presets with preset-patch configs and effect disposers', async () => {
  const { registry, calls } = registryDouble()
  const log = logger()
  const { ctx, effects } = fakeCtx({
    registry,
    entries: [entry({
      preset: 'standard',
      config: { persona: { prefix: 'patched persona' } },
    })],
  })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-init-'))
  try {
    const controller = createPresetController({
      ctx, logger: log, prefsDir: dir, baseUrl: 'file:///dsh/', skillsDir: '/dsh/skills',
    })
    await controller.init()

    assert.equal(calls.register.length, DEFINITIONS.length)
    assert.deepEqual(calls.register.map(definition => definition.id), ['standard', 'ptc', 'minimal', 'cordis'])
    const standard = calls.register[0]
    assert.deepEqual(standard.plugins.find(row => row.id === 'persona').config, { prefix: 'patched persona' })
    const skills = standard.plugins.find(row => row.id === 'skill-filesystem')
    assert.deepEqual(skills.config.customSkillDirs, ['/dsh/skills'])
    assert.equal(effects.length, DEFINITIONS.length)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('init leaves a profile-declared preset alone', async () => {
  const { registry, calls } = registryDouble({
    async list() { return [{ id: 'standard' }] },
  })
  const { ctx } = fakeCtx({ registry })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-declared-'))
  try {
    const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
    await controller.init()
    assert.deepEqual(calls.register.map(definition => definition.id), ['ptc', 'minimal', 'cordis'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createOptions selects the preferred preset and mounts it in setup', async () => {
  const { registry, calls } = registryDouble()
  const { ctx } = fakeCtx({ registry })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-create-'))
  try {
    const store = new PrefsStore(dir)
    await store.writePreset('minimal')
    const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
    await controller.reload()
    const options = await controller.createOptions()
    assert.equal(options.agentPreset, 'minimal')
    assert.equal(typeof options.setup, 'function')
    await options.setup({ tag: 'agent-ctx' })
    assert.deepEqual(calls.mount, [{ ctx: { tag: 'agent-ctx' }, id: 'minimal' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('select covers same/saved/switched/locked/not-found/broken', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-select-'))
  try {
    const agent = { session: { header: {} } }

    {
      const { registry } = registryDouble({ presetForSession: () => 'standard' })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
      assert.deepEqual(await controller.select(agent, 'standard'), { code: 'same', id: 'standard', saved: true })
    }
    {
      const { registry } = registryDouble()
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
      assert.deepEqual(await controller.select(null, 'minimal'), { code: 'saved', id: 'minimal', saved: true })
    }
    {
      const { registry, calls } = registryDouble({ presetForSession: () => 'standard' })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
      assert.deepEqual(await controller.select(agent, 'minimal'), { code: 'switched', id: 'minimal', saved: true })
      assert.deepEqual(calls.select.map(call => call.id), ['minimal'])
    }
    {
      const { registry, calls } = registryDouble({ presetForSession: () => 'standard' })
      const { ctx } = fakeCtx({ registry, turn: { openTurnStartSeq: null, lastTurn: 2 } })
      const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
      assert.deepEqual(await controller.select(agent, 'minimal'), {
        code: 'locked', id: 'minimal', current: 'standard', saved: true,
      })
      assert.equal(calls.select.length, 0)
    }
    {
      const { registry } = registryDouble({ async resolve() { throw new Error('not found') } })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
      assert.deepEqual(await controller.select(agent, 'nope'), { code: 'not-found', id: 'nope' })
    }
    {
      const { registry } = registryDouble({ async resolve() { return { id: 'minimal', broken: 'boom' } } })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
      assert.deepEqual(await controller.select(agent, 'minimal'), { code: 'broken', id: 'minimal', reason: 'boom' })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resumeOptions uses the recorded preset, then the default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-resume-'))
  try {
    const { registry, calls } = registryDouble()
    const persistence = {
      async open() {
        return {
          header: { agentPreset: 'minimal' },
          async read() { return { events: [] } },
          async close() {},
        }
      },
    }
    const { ctx } = fakeCtx({ registry })
    ctx.sessionPersistence = persistence
    const controller = createPresetController({ ctx, logger: logger(), prefsDir: dir })
    const options = await controller.resumeOptions('s-1')
    await options.setup({ tag: 'resumed' })
    assert.deepEqual(calls.mount, [{ ctx: { tag: 'resumed' }, id: 'minimal' }])

    delete ctx.sessionPersistence
    const fallback = await controller.resumeOptions('s-2')
    await fallback.setup({ tag: 'fallback' })
    assert.deepEqual(calls.mount.at(-1), { ctx: { tag: 'fallback' }, id: 'standard' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('profile preset config is the fallback when the persisted choice is absent', async () => {
  const { registry, calls } = registryDouble()
  const { ctx } = fakeCtx({ registry })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-config-'))
  try {
    const controller = createPresetController({
      ctx, logger: logger(), prefsDir: dir, config: { preset: 'minimal' },
    })
    await controller.reload()
    assert.equal(controller.defaultId(), 'minimal')
    const options = await controller.createOptions()
    assert.equal(options.agentPreset, 'minimal')
    await options.setup({})
    assert.deepEqual(calls.mount, [{ ctx: {}, id: 'minimal' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
