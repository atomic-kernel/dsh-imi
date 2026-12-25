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
} from '../dist/src/presets/index.js'
import { DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID } from '../dist/src/presets/host-rows.js'
import { PrefsStore } from '../dist/src/window/prefs.js'
import type { Agent, HostContext, LoaderRowOptions, Logger, TurnBoundary } from '../src/host.js'
import type { PatchLoader, PresetController, PresetCreateOptions, PresetDefinition, PresetRow } from '../src/presets/index.js'

/** loader 行视图（src/presets/index.ts 的局部 LoaderRow 未导出；这里是同一形状）。 */
interface LoaderRowView {
  disabled?: boolean
  options?: { name?: string; config?: unknown }
}

/** 插件行视图读取（definition.plugins 在 src 里是 readonly unknown[]）。 */
const rowsOf = (definition: PresetDefinition): PresetRow[] => definition.plugins as PresetRow[]

function entry(config: unknown, { name = PRESET_PATCH_MODULE, disabled = false }: { name?: string; disabled?: boolean } = {}): LoaderRowView {
  return { options: { name, config }, disabled }
}

function loader(entries: LoaderRowView[]): PatchLoader {
  return { entries: () => entries }
}

/** 假 logger：warn 推入 warnings；info 是 Logger 合同要求的成员（presets 只消费 warn）。 */
function logger(): Logger & { warnings: string[] } {
  const warnings: string[] = []
  return { warnings, warn: (message: string) => warnings.push(String(message)), info: () => {} }
}

/** presets 消费的 loader 面：读 preset-patch 行（entries）+ host-rows.ts 补挂行（create/remove）。 */
interface FakeLoader extends PatchLoader {
  create(options: LoaderRowOptions): Promise<string>
  remove(id: string): void
}

/** 假宿主 ctx：只实现 presets 消费的成员（agentPresets/loader/agents/effect/extend + 可选 sessionPersistence），
 *  缺 logger/on/baseUrl 等，注入时按 HostContext 视图收窄。 */
interface FakePresetCtx {
  agentPresets: FakeRegistry
  loader: FakeLoader
  agents: { turnBoundaryOf: () => TurnBoundary }
  get(name: string): unknown
  effect(fn: () => unknown): unknown
  extend(options?: { baseUrl?: string }): { get(name: string): unknown }
  sessionPersistence?: { open(sessionId: string, access: 'read'): Promise<unknown> }
}

interface FakeCtxOptions {
  registry?: FakeRegistry
  entries?: LoaderRowView[]
  turn?: TurnBoundary
}

function fakeCtx({ registry, entries = [], turn = { openTurnStartSeq: null, lastTurn: 0 } }: FakeCtxOptions = {}) {
  const effects: unknown[] = []
  const extended: Array<string | undefined> = []
  /** host-rows.ts 补挂的行：记录创建与移除；创建后 entries() 里就能看到它，get 也能读到它提供的服务（宿主语义）。 */
  const mounted = { created: [] as LoaderRowOptions[], removed: [] as string[] }
  const base = loader(entries)
  const ctx: FakePresetCtx = {
    agentPresets: registry as FakeRegistry,
    loader: {
      entries: () => [...base.entries!(), ...mounted.created.map(options => ({ options }))],
      async create(options) {
        mounted.created.push(options)
        return options.id ?? ''
      },
      remove(id) {
        mounted.removed.push(id)
      },
    },
    agents: { turnBoundaryOf: () => turn },
    get: (name) => {
      if (name === 'subagentModelSelection') {
        return mounted.created.length > 0 ? {} : undefined
      }
      return name === 'agentPresets' ? registry : undefined
    },
    effect: (fn) => { effects.push(fn()); return effects.at(-1) },
    extend: (options) => {
      extended.push(options?.baseUrl)
      return { get: name => (name === 'agentPresets' ? registry : undefined) }
    },
  }
  return { ctx, effects, extended, mounted }
}

/** fake agentPresets registry（用例按需覆盖成员）。 */
interface FakeRegistry {
  defaultId?: string
  list(): Promise<Array<{ id?: string }>>
  register(definition: PresetDefinition): Promise<() => void>
  resolve(id: string): Promise<{ id: string; broken?: string }>
  mount(ctx: unknown, id: string): Promise<{ id: string }>
  select(agent: unknown, id: string): Promise<string>
  presetForSession(): string | null
}

interface RegistryCalls {
  register: PresetDefinition[]
  mount: Array<{ ctx: unknown; id: string }>
  select: Array<{ agent: unknown; id: string }>
}

function registryDouble(overrides: Partial<FakeRegistry> = {}): { registry: FakeRegistry; calls: RegistryCalls } {
  const calls: RegistryCalls = { register: [], mount: [], select: [] }
  const base: FakeRegistry = {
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
  assert.equal((patches.get('standard')!.get('persona') as { prefix: string }).prefix, 'two') // 上一行已断言只有 standard
  assert.equal((patches.get('standard')!.get('compaction-basic') as { maxTokens: number }).maxTokens, 1)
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

  assert.deepEqual((patched.plugins[0] as PresetRow).config, { prefix: 'new' })
  assert.deepEqual(((patched.plugins[1] as { config: PresetRow[] }).config[0] as PresetRow).config, { maxTokens: 131072 })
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
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log, prefsDir: dir,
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
    assert.deepEqual(rowsOf(standard).find(row => row.id === 'persona')!.config, { prefix: 'patched persona' }) // 注册的 standard 含 persona 行
    // __jsExpr 原样透传（不 pin 成字面量；由宿主 loader 在注册锚下求值）
    const skills = rowsOf(standard).find(row => row.id === 'skill-filesystem')
    assert.ok(skills) // 注册的 standard 含 skill-filesystem 行
    assert.deepEqual((skills.config as { customSkillDirs: unknown }).customSkillDirs, [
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
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(), prefsDir: dir,
      readDeclaration: id => ({ definition: { id, plugins: [] } }),
    })
    await controller.init()
    assert.deepEqual(calls.register.map(definition => definition.id), ['ptc', 'minimal', 'cordis'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 老版 standard / ptc 声明里的 delegation 分组：tool-subagent 行要求 subagentModelSelection（host-rows.ts）。 */
const DELEGATION_ROWS = [
  { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
  { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { modelSelectionSettings: true } },
]

test('init mounts the host row a declaration needs before registering it: once, owned by an effect', async () => {
  const base = registryDouble()
  const log = logger()
  /** 每次注册时已经补挂的行数：老 registry 的 register() 会立即挂载声明，所以行必须先于注册到位。 */
  const rowsAtRegister: number[] = []
  const { ctx, effects, mounted } = fakeCtx({
    registry: { ...base.registry, async register(definition: PresetDefinition) { rowsAtRegister.push(mounted.created.length); return base.registry.register(definition) } },
  })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-host-row-'))
  try {
    const controller = createPresetController({
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log, prefsDir: dir,
      // standard 与 ptc 的声明都带这一行：只补挂一次。
      readDeclaration: id => ({
        definition: {
          id,
          plugins: id === 'standard' || id === 'ptc'
            ? [{ id: 'delegation', name: 'cordis:group', group: true, config: DELEGATION_ROWS }]
            : [],
        },
      }),
    })
    await controller.init()

    assert.equal(base.calls.register.length, PRESET_IDS.length)
    assert.deepEqual(mounted.created, [{
      id: DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID,
      name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings',
    }])
    // standard 是第一个注册的声明：注册它之前行已经在了；之后只注册一次，不再重复补挂。
    assert.deepEqual(rowsAtRegister, PRESET_IDS.map(() => 1))
    assert.equal(effects.length, PRESET_IDS.length + 1) // 四个注册的 disposer + 这一行
    assert.deepEqual(log.warnings, [])

    // 这一行与 dsh-imi 插件同寿：dsh-imi fiber 卸载时（全部 disposer 运行）只移除它。
    for (const dispose of effects) (dispose as () => void)()
    assert.deepEqual(mounted.removed, [DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('init mounts nothing unless a registered declaration asks for the service', async () => {
  const declarations: Array<[string, PresetDefinition['plugins']]> = [
    // 0.4.0 起的键名是 modelSelection：不命中。
    ['renamed key', [{ id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { modelSelection: true } }]],
    ['no such row', []],
  ]
  for (const [label, plugins] of declarations) {
    const { registry } = registryDouble()
    const log = logger()
    const { ctx, effects, mounted } = fakeCtx({ registry })
    const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-no-row-'))
    try {
      const controller = createPresetController({
        ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
        logger: log, prefsDir: dir,
        readDeclaration: id => ({ definition: { id, plugins } }),
      })
      await controller.init()

      assert.deepEqual(mounted.created, [], label)
      assert.equal(effects.length, PRESET_IDS.length, label)
      assert.deepEqual(log.warnings, [], label)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // profile 的 preset-patch 把这一行改成 false：按套用后的声明判断，不补挂。
  const { registry } = registryDouble()
  const { ctx, mounted } = fakeCtx({
    registry,
    entries: [entry({ preset: 'standard', config: { 'tool-subagent': { modelSelectionSettings: false } } })],
  })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-patched-out-'))
  try {
    const controller = createPresetController({
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(), prefsDir: dir,
      readDeclaration: id => ({
        definition: {
          id,
          plugins: id === 'standard' ? [{ id: 'delegation', name: 'cordis:group', group: true, config: DELEGATION_ROWS }] : [],
        },
      }),
    })
    await controller.init()
    assert.deepEqual(mounted.created, [])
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
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log, prefsDir: dir,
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
    assert.deepEqual(((definition.plugins[0] as PresetRow).config as { customSkillDirs: unknown }).customSkillDirs, [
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
  const makeTree = async (name: string) => {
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
      get: (name: string) => (name === 'profileContext' ? { installAnchor: join(a.base, 'package.json') } : undefined),
    }
    const loaderBase = pathToFileURL(join(c.base, 'node_modules', '@deepseek-ai', 'dsh-base', '')).href
    const ctxLoader = { loader: { entries: () => [{ parent: { tree: { ctx: { baseUrl: loaderBase } } } }] } }

    // 1) profileContext.installAnchor（profile boot 生产路径）优先于环境变量
    process.env.DSH_INSTALL_DIR = b.base
    try {
      assert.equal(resolvePresetYml(ctxProfile as unknown as HostContext, 'standard'), a.yml)
    } finally {
      delete process.env.DSH_INSTALL_DIR
    }

    // 2) DSH_INSTALL_DIR 环境变量（无 profileContext 时）
    process.env.DSH_INSTALL_DIR = b.base
    try {
      assert.equal(resolvePresetYml({} as unknown as HostContext, 'standard'), b.yml)
    } finally {
      delete process.env.DSH_INSTALL_DIR
    }

    // 3) loader 行里的安装锚（含 /node_modules/ 的 baseUrl；前两者皆无时）
    assert.equal(resolvePresetYml(ctxLoader as unknown as HostContext, 'standard'), c.yml)

    // 3b) 环境变量优先于 loader 锚
    process.env.DSH_INSTALL_DIR = b.base
    try {
      assert.equal(resolvePresetYml(ctxLoader as unknown as HostContext, 'standard'), b.yml)
    } finally {
      delete process.env.DSH_INSTALL_DIR
    }

    // 4) 全部落空 → undefined
    assert.equal(resolvePresetYml({ baseUrl: 'file:///nonexistent-profile/' } as unknown as HostContext, 'standard'), undefined)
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
    const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
    await controller.reload()
    const options = await controller.createOptions()
    assert.equal(options.agentPreset, 'minimal')
    assert.equal(typeof options.setup, 'function')
    assert.ok(options.setup) // createOptions 必带 setup
    await options.setup({ tag: 'agent-ctx' })
    assert.deepEqual(calls.mount, [{ ctx: { tag: 'agent-ctx' }, id: 'minimal' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('select covers same/saved/switched/locked/not-found/broken', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-preset-select-'))
  try {
    // 假 agent：只有 session.header（presets 只读 header）。
    const agent = { session: { header: {} } } as unknown as Agent

    {
      const { registry } = registryDouble({ presetForSession: () => 'standard' })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
      assert.deepEqual(await controller.select(agent, 'standard'), { code: 'same', id: 'standard', saved: true })
    }
    {
      const { registry } = registryDouble()
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
      assert.deepEqual(await controller.select(null, 'minimal'), { code: 'saved', id: 'minimal', saved: true })
    }
    {
      const { registry, calls } = registryDouble({ presetForSession: () => 'standard' })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
      assert.deepEqual(await controller.select(agent, 'minimal'), { code: 'switched', id: 'minimal', saved: true })
      assert.deepEqual(calls.select.map(call => call.id), ['minimal'])
    }
    {
      const { registry, calls } = registryDouble({ presetForSession: () => 'standard' })
      const { ctx } = fakeCtx({ registry, turn: { openTurnStartSeq: null, lastTurn: 2 } })
      const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
      assert.deepEqual(await controller.select(agent, 'minimal'), {
        code: 'locked', id: 'minimal', current: 'standard', saved: true,
      })
      assert.equal(calls.select.length, 0)
    }
    {
      const { registry } = registryDouble({ async resolve() { throw new Error('not found') } })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
      assert.deepEqual(await controller.select(agent, 'nope'), { code: 'not-found', id: 'nope' })
    }
    {
      const { registry } = registryDouble({ async resolve() { return { id: 'minimal', broken: 'boom' } } })
      const { ctx } = fakeCtx({ registry })
      const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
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
    const controller = createPresetController({ ctx: ctx as unknown as HostContext, logger: logger(), prefsDir: dir }) // 假 ctx（见 fakeCtx）
    const options = await controller.resumeOptions('s-1')
    assert.ok(options.setup) // createOptions 必带 setup
    await options.setup({ tag: 'resumed' })
    assert.deepEqual(calls.mount, [{ ctx: { tag: 'resumed' }, id: 'minimal' }])

    delete ctx.sessionPersistence
    const fallback = await controller.resumeOptions('s-2')
    assert.ok(fallback.setup) // resumeOptions 必带 setup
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
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(), prefsDir: dir, config: { preset: 'minimal' },
    })
    await controller.reload()
    assert.equal(controller.defaultId(), 'minimal')
    const options = await controller.createOptions()
    assert.equal(options.agentPreset, 'minimal')
    assert.ok(options.setup) // createOptions 必带 setup
    await options.setup({})
    assert.deepEqual(calls.mount, [{ ctx: {}, id: 'minimal' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
