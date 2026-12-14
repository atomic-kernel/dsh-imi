import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  PRESET_IDS,
  PRESET_PATCH_MODULE,
  applyRowPatches,
  createPresetController,
  readPresetPatches,
  readPresetPatch,
  resolvePresetYml,
} from '../dist/presets/index.js'
import { PrefsStore } from '../dist/window/prefs.js'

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
  const extended = []
  const ctx = {
    agentPresets: registry,
    loader: loader(entries),
    agents: { turnBoundaryOf: () => turn },
    get: name => (name === 'agentPresets' ? registry : undefined),
    effect: (fn) => { effects.push(fn()); return effects.at(-1) },
    extend: (options) => {
      extended.push(options?.baseUrl)
      return { get: name => (name === 'agentPresets' ? registry : undefined) }
    },
  }
  return { ctx, effects, extended }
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
  const { ctx, effects, extended } = fakeCtx({
    registry,
    entries: [entry({
      preset: 'standard',
      config: { persona: { prefix: 'patched persona' } },
    })],
  })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-init-'))
  try {
    const controller = createPresetController({
      ctx, logger: log, prefsDir: dir,
      readDeclaration: id => ({
        path: `/upstream/${id}.patch.yml`,
        definition: {
          id,
          plugins: [
            { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'old' } },
            {
              id: 'skill-filesystem',
              name: '@deepseek-ai/dsh-skill-filesystem',
              config: {
                customSkillDirs: [
                  { __jsExpr: "createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')" },
                ],
              },
            },
          ],
        },
      }),
    })
    await controller.init()

    assert.equal(calls.register.length, PRESET_IDS.length)
    assert.deepEqual(calls.register.map(definition => definition.id), ['standard', 'ptc', 'minimal', 'cordis'])
    const standard = calls.register[0]
    assert.deepEqual(standard.plugins.find(row => row.id === 'persona').config, { prefix: 'patched persona' })
    // __jsExpr 原样透传（不 pin 成字面量；由宿主 loader 在注册锚下求值）
    const skills = standard.plugins.find(row => row.id === 'skill-filesystem')
    assert.deepEqual(skills.config.customSkillDirs, [
      { __jsExpr: "createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')" },
    ])
    // 注册锚 = yml 自身路径（dsh-tui 同款 ctx.extend({ baseUrl })）
    assert.deepEqual(extended,
      ['standard', 'ptc', 'minimal', 'cordis'].map(id => `file:///upstream/${id}.patch.yml`))
    assert.equal(effects.length, PRESET_IDS.length)
    assert.equal(log.warnings.length, 0)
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
    const controller = createPresetController({
      ctx, logger: logger(), prefsDir: dir,
      readDeclaration: id => ({ definition: { id, plugins: [] } }),
    })
    await controller.init()
    assert.deepEqual(calls.register.map(definition => definition.id), ['ptc', 'minimal', 'cordis'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('init warns once when no upstream declaration can be resolved', async () => {
  const { registry } = registryDouble()
  const log = logger()
  const { ctx } = fakeCtx({ registry })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-empty-'))
  try {
    const controller = createPresetController({
      ctx, logger: log, prefsDir: dir,
      readDeclaration: () => undefined,
    })
    await controller.init()
    assert.ok(log.warnings.some(message => message.includes('no preset declarations available')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readPresetPatch keeps !!js unevaluated and rejects invalid declarations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-read-patch-'))
  try {
    const valid = join(dir, 'standard.patch.yml')
    await writeFile(valid, [
      '- insert:',
      '    - id: agent-preset-standard',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: standard',
      '        order: 1',
      '        plugins:',
      '          - id: skill-filesystem',
      "            name: '@deepseek-ai/dsh-skill-filesystem'",
      '            config:',
      '              customSkillDirs:',
      "                - !!js \"process.getBuiltinModule('node:path').join('x')\"",
      '',
    ].join('\n'), 'utf8')

    const definition = readPresetPatch(valid)
    assert.equal(definition.id, 'standard')
    assert.equal(definition.order, 1)
    assert.deepEqual(definition.plugins[0].config.customSkillDirs, [
      { __jsExpr: "process.getBuiltinModule('node:path').join('x')" },
    ])

    const foreign = join(dir, 'foreign.patch.yml')
    await writeFile(foreign, "- insert:\n    - id: x\n      name: '@some/other'\n      config:\n        id: x\n        plugins: []\n", 'utf8')
    assert.throws(() => readPresetPatch(foreign), /invalid upstream preset declaration/u)

    const scalar = join(dir, 'scalar.patch.yml')
    await writeFile(scalar, 'just: a-map\n', 'utf8')
    assert.throws(() => readPresetPatch(scalar), /invalid upstream preset declaration/u)

    const empty = join(dir, 'empty.patch.yml')
    await writeFile(empty, '[]\n', 'utf8')
    assert.throws(() => readPresetPatch(empty), /invalid upstream preset declaration/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolvePresetYml walks install anchors in order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-imi-yml-anchors-'))
  const makeTree = async (name) => {
    const base = join(root, name)
    const yml = join(base, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml')
    await mkdir(dirname(yml), { recursive: true })
    await writeFile(yml, '[]\n', 'utf8')
    return { base, yml }
  }
  const inheritedEnv = process.env.DSH_INSTALL_DIR
  delete process.env.DSH_INSTALL_DIR
  try {
    const a = await makeTree('a')
    const b = await makeTree('b')
    const c = await makeTree('c')

    const ctxProfile = {
      get: name => (name === 'profileContext' ? { installAnchor: join(a.base, 'package.json') } : undefined),
    }
    const loaderBase = pathToFileURL(join(c.base, 'node_modules', '@deepseek-ai', 'dsh-base', '')).href
    const ctxLoader = { loader: { entries: () => [{ parent: { tree: { ctx: { baseUrl: loaderBase } } } }] } }

    // 1) profileContext.installAnchor（profile boot 生产路径）优先于环境变量
    process.env.DSH_INSTALL_DIR = b.base
    try {
      assert.equal(resolvePresetYml(ctxProfile, 'standard'), a.yml)
    } finally {
      delete process.env.DSH_INSTALL_DIR
    }

    // 2) DSH_INSTALL_DIR 环境变量（无 profileContext 时）
    process.env.DSH_INSTALL_DIR = b.base
    try {
      assert.equal(resolvePresetYml({}, 'standard'), b.yml)
    } finally {
      delete process.env.DSH_INSTALL_DIR
    }

    // 3) loader 行里的安装锚（含 /node_modules/ 的 baseUrl；前两者皆无时）
    assert.equal(resolvePresetYml(ctxLoader, 'standard'), c.yml)

    // 3b) 环境变量优先于 loader 锚
    process.env.DSH_INSTALL_DIR = b.base
    try {
      assert.equal(resolvePresetYml(ctxLoader, 'standard'), b.yml)
    } finally {
      delete process.env.DSH_INSTALL_DIR
    }

    // 4) 全部落空 → undefined
    assert.equal(resolvePresetYml({ baseUrl: 'file:///nonexistent-profile/' }, 'standard'), undefined)
  } finally {
    if (inheritedEnv !== undefined) process.env.DSH_INSTALL_DIR = inheritedEnv
    await rm(root, { recursive: true, force: true })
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
