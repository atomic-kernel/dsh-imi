import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CUA_PATCH_SPEC,
  CUA_SWITCH_ROW,
  createCuaController,
  cuaGroupRow,
  readCuaPatch,
} from '../dist/src/cua.js'
import { CUA_DEFAULTS, PrefsStore, parseCua } from '../dist/src/window/prefs.js'
import { resolveDshFile } from '../dist/src/upstream.js'
import type { HostContext, LoaderEntry, LoaderRowOptions, Logger } from '../src/host.js'
import type { CuaRow } from '../src/cua.js'

/** 宿主 cua.patch.yml 的行（形状同 dsh-web-app 0.3.0-rc.4；`!!js` 已是解析后的 `{ __jsExpr }`）。 */
const ROWS: CuaRow[] = [
  {
    id: 'ui-cua',
    name: '@deepseek-ai/dsh-cua',
    disabled: { __jsExpr: "process.platform !== 'darwin' && process.platform !== 'win32'" },
  },
  {
    id: 'cua-runtime',
    name: '@deepseek-ai/dsh-cua/runtime-group',
    group: true,
    config: [
      { id: 'cua-provider-registry', name: '@deepseek-ai/dsh-computer-use', inject: ['cuaEnabled'] },
      {
        id: 'cua-windows',
        name: '@deepseek-ai/dsh-cua-windows',
        inject: ['cuaEnabled'],
        disabled: { __jsExpr: "process.platform !== 'win32'" },
        config: { agentPreset: 'ptc' },
      },
      { id: 'app-cast', name: '@deepseek-ai/dsh-app-cast', inject: ['cuaEnabled'] },
    ],
  },
]

const YML = [
  '- insert:',
  '    - id: ui-cua',
  "      name: '@deepseek-ai/dsh-cua'",
  '      disabled: !!js "process.platform !== \'darwin\' && process.platform !== \'win32\'"',
  '    - id: cua-runtime',
  "      name: '@deepseek-ai/dsh-cua/runtime-group'",
  '      group: true',
  '      config:',
  '        - id: cua-provider-registry',
  "          name: '@deepseek-ai/dsh-computer-use'",
  '          inject: [cuaEnabled]',
  '        - id: cua-windows',
  "          name: '@deepseek-ai/dsh-cua-windows'",
  '          inject: [cuaEnabled]',
  '          disabled: !!js process.platform !== \'win32\'',
  '          config:',
  '            agentPreset: ptc',
  '',
].join('\n')

/** 本 bundle 声明的开关载体行（cordis.patch.yml 的 ui-cua），在 profile 的 include 树里。 */
const CARRIER: FakeEntry = { id: `include:${CUA_SWITCH_ROW}`, options: { id: CUA_SWITCH_ROW, name: '@deepseek-ai/dsh-cua' } }

function logger(): Logger & { warnings: string[] } {
  const warnings: string[] = []
  return { warnings, warn: message => warnings.push(String(message)), info: () => {} }
}

interface FakeEntry {
  id: string
  disabled?: boolean
  options: LoaderRowOptions
}

/** fake loader：根树语义（create 回完整行 id = options.id），记录 create/remove；createThrows = create 一律抛错。 */
function fakeLoader(entries: FakeEntry[] = [], { createThrows = false }: { createThrows?: boolean } = {}) {
  const store = new Map(entries.map(entry => [entry.options.id, { ...entry, options: { ...entry.options } }]))
  const created: LoaderRowOptions[] = []
  const removed: string[] = []
  const loader = {
    entries: (): Iterable<LoaderEntry> => store.values(),
    async create(options: LoaderRowOptions): Promise<string> {
      created.push(options)
      if (createThrows) throw new Error('EntryValidationError: invalid entry options')
      store.set(options.id!, { id: options.id!, options })
      return options.id!
    },
    remove(id: string): void {
      removed.push(id)
      store.delete(id)
    },
  }
  return { loader, created, removed, store }
}

/** fake configEditor：entries 同 loader；edit 记录 change 的结果并写回该行（模拟“写进 profile 并应用”）。 */
function fakeEditor(entriesOf: () => Iterable<LoaderEntry>, { editThrows = false }: { editThrows?: boolean } = {}) {
  const edits: Array<{ id: string; config: Record<string, unknown> }> = []
  const editor = {
    entries: (): Iterable<LoaderEntry> => entriesOf(),
    async edit(
      entry: LoaderEntry,
      change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<void> {
      if (editThrows) throw new Error('Configuration for "ui-cua" is overridden by a home patch or command-line overlay')
      const current = (entry.options?.config ?? {}) as Record<string, unknown>
      const config = change(current, {})
      edits.push({ id: entry.options!.id!, config })
      entry.options = { ...entry.options!, config }
    },
  }
  return { editor, edits }
}

/** 假宿主 ctx：loader（默认带开关载体行）+ effect（记录 disposer）+ configEditor + 可选的 profileContext。 */
function fakeCtx(options: {
  entries?: FakeEntry[]
  createThrows?: boolean
  effectThrows?: boolean
  installAnchor?: string
  loader?: unknown
  noEditor?: boolean
} = {}) {
  const fake = options.loader === undefined
    ? fakeLoader(options.entries ?? [CARRIER], { createThrows: options.createThrows })
    : undefined
  const fakeEditor_ = fake ? fakeEditor(() => fake.loader.entries()) : undefined
  const effects: Array<() => void> = []
  const ctx = {
    loader: options.loader ?? fake!.loader,
    effect: (fn: () => () => void) => {
      if (options.effectThrows) throw new Error('INACTIVE_EFFECT')
      effects.push(fn())
      return () => {}
    },
    get: (name: string) => {
      if (name === 'profileContext' && options.installAnchor !== undefined) return { installAnchor: options.installAnchor }
      if (name === 'configEditor' && fakeEditor_ !== undefined && options.noEditor !== true) return fakeEditor_.editor
      return undefined
    },
  }
  return {
    ctx,
    effects,
    edits: fakeEditor_?.edits ?? [],
    ...(fake ?? { created: [], removed: [], store: new Map<string, FakeEntry>() }),
  }
}

async function withDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-cua-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const childrenOf = (row: LoaderRowOptions | CuaRow): CuaRow[] => row.config as CuaRow[]

test('cuaGroupRow: providers never time out, !!js stays unevaluated, the input is untouched', () => {
  const group = cuaGroupRow(ROWS)

  assert.equal(group.id, 'cua-runtime')
  assert.equal(group.group, true)
  const children = childrenOf(group)
  assert.deepEqual(children.find(row => row.id === 'cua-windows')!.config, { agentPreset: 'ptc', approvalTimeoutMs: false })
  assert.deepEqual(children.find(row => row.id === 'cua-windows')!.disabled, { __jsExpr: "process.platform !== 'win32'" })
  assert.equal('config' in children.find(row => row.id === 'cua-provider-registry')!, false)
  assert.equal('config' in children.find(row => row.id === 'app-cast')!, false)
  // 输入不被改写
  assert.deepEqual((ROWS[1]!.config as CuaRow[]).find(row => row.id === 'cua-windows')!.config, { agentPreset: 'ptc' })
})

test('readCuaPatch keeps !!js unevaluated and rejects declarations without ui-cua or cua-runtime', async () => {
  await withDir(async (dir) => {
    const valid = join(dir, 'cua.patch.yml')
    await writeFile(valid, YML, 'utf8')
    const rows = readCuaPatch(valid)
    assert.deepEqual(rows.map(row => row.id), ['ui-cua', 'cua-runtime'])
    assert.deepEqual(rows[0]!.disabled, { __jsExpr: "process.platform !== 'darwin' && process.platform !== 'win32'" })

    for (const [name, text] of [
      ['no-group', '- insert:\n    - id: ui-cua\n      name: x\n'],
      ['no-switch', '- insert:\n    - id: cua-runtime\n      name: x\n      group: true\n      config: []\n'],
      ['not-insert', '- id: ui-cua\n'],
      ['empty', '[]\n'],
    ] as const) {
      const path = join(dir, `${name}.yml`)
      await writeFile(path, text, 'utf8')
      assert.throws(() => readCuaPatch(path), /invalid upstream cua declaration/u, name)
    }
  })
})

// 机器上装有 DSH（DSH_INSTALL_DIR）时顺带核对真实安装的 cua.patch.yml 仍符合本模块的形状假设。
test('the installed DSH declaration parses and overlays with the production code', { skip: process.env.DSH_INSTALL_DIR === undefined }, () => {
  const path = resolveDshFile({} as HostContext, CUA_PATCH_SPEC)
  assert.ok(path, 'cua.patch.yml resolves from DSH_INSTALL_DIR')
  const group = cuaGroupRow(readCuaPatch(path))
  assert.equal(group.group, true)
  for (const child of group.config as CuaRow[]) {
    if (child.id === 'cua-windows' || child.id === 'cua-macos') {
      assert.equal((child.config as { approvalTimeoutMs?: unknown }).approvalTimeoutMs, false)
      assert.equal((child.config as { agentPreset?: unknown }).agentPreset, 'ptc')
    }
  }
})

test('cua.json holds only danger-full-access: parseCua falls back; PrefsStore round-trips and tolerates corruption', async () => {
  assert.deepEqual(parseCua(undefined), { ...CUA_DEFAULTS })
  assert.deepEqual(parseCua('{nope'), { ...CUA_DEFAULTS })
  assert.deepEqual(parseCua({ dangerFullAccess: 'yes', enabled: false }), { ...CUA_DEFAULTS })
  assert.deepEqual(parseCua({ dangerFullAccess: true }), { dangerFullAccess: true })
  await withDir(async (dir) => {
    const store = new PrefsStore(dir)
    assert.deepEqual(await store.readCua(), { ...CUA_DEFAULTS })
    await store.writeCua({ dangerFullAccess: true })
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'cua.json'), 'utf8')), { dangerFullAccess: true })
    assert.deepEqual(await store.readCua(), { dangerFullAccess: true })
    await writeFile(join(dir, 'cua.json'), '{nope', 'utf8')
    assert.deepEqual(await store.readCua(), { ...CUA_DEFAULTS })
  })
})

test('init mounts the provider group once and owns it for the fiber lifetime; the carrier row stays where the bundle declared it', async () => {
  await withDir(async (dir) => {
    const log = logger()
    const fake = fakeCtx()
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log,
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()

    assert.deepEqual(fake.created.map(row => row.id), ['cua-runtime'])
    assert.deepEqual(childrenOf(fake.created[0]!).find(row => row.id === 'cua-windows')!.config,
      { agentPreset: 'ptc', approvalTimeoutMs: false })
    assert.equal(fake.store.has(CUA_SWITCH_ROW), true)
    // 开关取自 ui-cua 行的配置；没有覆盖项时是 DSH 的默认值（开启、系统键鼠拦截）。
    assert.deepEqual(controller.status(), { code: 'ok', prefs: { enabled: true, systemInput: false, dangerFullAccess: false } })
    assert.equal(controller.dangerFullAccess(), false)
    assert.equal(log.warnings.length, 0)

    // dsh-imi fiber 卸载：只移除自己挂的分组行。
    assert.equal(fake.effects.length, 1)
    fake.effects[0]!()
    assert.deepEqual(fake.removed, ['cua-runtime'])
    assert.deepEqual(controller.status(), { code: 'unavailable' })
  })
})

test('init reads the danger-full-access preference', async () => {
  await withDir(async (dir) => {
    await new PrefsStore(dir).writeCua({ dangerFullAccess: true })
    const fake = fakeCtx()
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(),
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()
    assert.equal(controller.dangerFullAccess(), true)
    assert.deepEqual(controller.status(), { code: 'ok', prefs: { enabled: true, systemInput: false, dangerFullAccess: true } })
  })
})

test('init resolves cua.patch.yml from the DSH install through the shared anchors', async () => {
  await withDir(async (dir) => {
    const webApp = join(dir, 'node_modules', '@deepseek-ai', 'dsh-web-app')
    await mkdir(webApp, { recursive: true })
    await writeFile(join(webApp, 'cua.patch.yml'), YML, 'utf8')
    await writeFile(join(dir, 'package.json'), '{}', 'utf8')
    const fake = fakeCtx({ installAnchor: join(dir, 'package.json') })
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(),
      prefsDir: dir,
    })
    await controller.init()
    assert.deepEqual(fake.created.map(row => row.id), ['cua-runtime'])
  })
})

test('init is unavailable (with one warning, nothing mounted) when the host cannot provide cua', async () => {
  // 没有任何安装锚点时才解析不到 cua.patch.yml：用例期间屏蔽环境里的 DSH_INSTALL_DIR。
  const inheritedEnv = process.env.DSH_INSTALL_DIR
  delete process.env.DSH_INSTALL_DIR
  try {
    const cases: Array<[string, () => { ctx: unknown; log: ReturnType<typeof logger>; fake?: ReturnType<typeof fakeCtx> }]> = [
      ['no upstream declaration', () => {
        const fake = fakeCtx() // 没有任何安装锚点：解析不到 cua.patch.yml
        return { ctx: fake.ctx, log: logger(), fake }
      }],
      ['invalid upstream declaration', () => {
        const fake = fakeCtx()
        return { ctx: fake.ctx, log: logger(), fake }
      }],
      ['loader without runtime mount API', () => {
        const log = logger()
        const ctx = { loader: { entries: () => [CARRIER] }, effect: () => () => {} }
        return { ctx, log }
      }],
      ['host without effect', () => {
        const log = logger()
        const fake = fakeCtx()
        return { ctx: { loader: fake.ctx.loader, get: fake.ctx.get }, log, fake }
      }],
      ['host without configEditor', () => {
        const log = logger()
        const fake = fakeCtx({ noEditor: true })
        return { ctx: fake.ctx, log, fake }
      }],
      ['carrier row missing', () => {
        const log = logger()
        const fake = fakeCtx({ entries: [] })
        return { ctx: fake.ctx, log, fake }
      }],
    ]
    for (const [label, make] of cases) {
      await withDir(async (dir) => {
        const made = make()
        const controller = createCuaController({
          ctx: made.ctx as HostContext, // 假 ctx（见 fakeCtx）
          logger: made.log,
          prefsDir: dir,
          readPatch: label === 'invalid upstream declaration' ? () => { throw new Error('invalid upstream cua declaration') } : undefined,
        })
        await controller.init()
        assert.deepEqual(controller.status(), { code: 'unavailable' }, label)
        assert.equal(made.fake?.created.length ?? 0, 0, label)
        assert.equal(made.log.warnings.length, 1, label)
      })
    }
  } finally {
    if (inheritedEnv !== undefined) process.env.DSH_INSTALL_DIR = inheritedEnv
  }
})

test('init mounts nothing when the profile declares the cua-runtime group; the switches stay available', async () => {
  await withDir(async (dir) => {
    const log = logger()
    const fake = fakeCtx({ entries: [CARRIER, { id: 'include:cua-runtime', options: { id: 'cua-runtime', name: '@deepseek-ai/dsh-cua/runtime-group', group: true } }] })
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log,
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()
    assert.equal(fake.created.length, 0)
    assert.match(log.warnings[0]!, /declared by the profile/u)
    assert.deepEqual(controller.status(), { code: 'ok', prefs: { enabled: true, systemInput: false, dangerFullAccess: false } })
    assert.deepEqual(await controller.set('enabled', false), { code: 'ok', value: false, saved: true })
    assert.deepEqual(fake.edits, [{ id: CUA_SWITCH_ROW, config: { enabled: false } }])
  })
})

test('init takes the mounted group back when its lifetime cannot be tied to the plugin', async () => {
  await withDir(async (dir) => {
    const log = logger()
    const fake = fakeCtx({ effectThrows: true })
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log,
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()
    assert.deepEqual(fake.created.map(row => row.id), ['cua-runtime'])
    assert.deepEqual(fake.removed, ['cua-runtime'])
    assert.deepEqual(controller.status(), { code: 'unavailable' })
    assert.equal(log.warnings.length, 1)
  })
})

test('init leaves nothing behind when the group fails to mount', async () => {
  await withDir(async (dir) => {
    const log = logger()
    const fake = fakeCtx({ createThrows: true })
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log,
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()
    assert.equal(fake.store.has('cua-runtime'), false)
    assert.deepEqual(controller.status(), { code: 'unavailable' })
    assert.match(log.warnings[0]!, /mount cua rows failed/u)
  })
})

test('status is unavailable on a platform where the ui-cua row is disabled', async () => {
  await withDir(async (dir) => {
    const fake = fakeCtx()
    fake.store.get(CUA_SWITCH_ROW)!.disabled = true // bundle 行的 `!!js` 在当前平台求值为 true
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(),
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()
    assert.deepEqual(fake.created.map(row => row.id), ['cua-runtime']) // 分组照挂：没有 cuaEnabled 时它是惰性的
    assert.deepEqual(controller.status(), { code: 'unavailable' })
    assert.deepEqual(await controller.set('enabled', true), { code: 'unavailable' })
    assert.deepEqual(await controller.set('dangerFullAccess', true), { code: 'unavailable' })
  })
})

test('set: enabled / systemInput edit the ui-cua row like the web toggles; dangerFullAccess only writes cua.json', async () => {
  await withDir(async (dir) => {
    const fake = fakeCtx()
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(),
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()

    assert.deepEqual(await controller.set('systemInput', true), { code: 'ok', value: true, saved: true })
    assert.deepEqual(await controller.set('enabled', false), { code: 'ok', value: false, saved: true })
    // 每次编辑带着该行已有的配置（与 web 的 configForms.set 相同：只写被改的字段及其它已写字段）。
    assert.deepEqual(fake.edits, [
      { id: CUA_SWITCH_ROW, config: { blockSystemInput: false } },
      { id: CUA_SWITCH_ROW, config: { blockSystemInput: false, enabled: false } },
    ])
    assert.deepEqual(fake.store.get(CUA_SWITCH_ROW)!.options.config, { blockSystemInput: false, enabled: false })
    assert.deepEqual(controller.status(), { code: 'ok', prefs: { enabled: false, systemInput: true, dangerFullAccess: false } })
    assert.equal(await readFile(join(dir, 'cua.json'), 'utf8').catch(() => 'missing'), 'missing') // 不写偏好

    assert.deepEqual(await controller.set('dangerFullAccess', true), { code: 'ok', value: true, saved: true })
    assert.deepEqual(fake.edits.length, 2) // 不碰 ui-cua 行
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'cua.json'), 'utf8')), { dangerFullAccess: true })
    assert.equal(controller.dangerFullAccess(), true)
  })
})

test('set: a write failure of cua.json is reported; the running value already applies', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, 'blocker'), '', 'utf8') // 偏好目录位置被一个文件占住：写入必然失败
    const log = logger()
    const fake = fakeCtx()
    const controller = createCuaController({
      ctx: fake.ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: log,
      prefsDir: join(dir, 'blocker'),
      readPatch: () => ROWS,
    })
    await controller.init()
    assert.deepEqual(await controller.set('dangerFullAccess', true), { code: 'ok', value: true, saved: false })
    assert.equal(controller.dangerFullAccess(), true)
    assert.ok(log.warnings.some(message => /write cua preference failed/u.test(message)))
  })
})

test('set: a rejected ui-cua edit propagates and changes nothing', async () => {
  await withDir(async (dir) => {
    const fake = fakeCtx()
    const editor = fakeEditor(() => fake.store.values(), { editThrows: true })
    const ctx = { ...fake.ctx, get: (name: string) => (name === 'configEditor' ? editor.editor : undefined) }
    const controller = createCuaController({
      ctx: ctx as unknown as HostContext, // 假 ctx（见 fakeCtx）
      logger: logger(),
      prefsDir: dir,
      readPatch: () => ROWS,
    })
    await controller.init()
    await assert.rejects(controller.set('enabled', false), /overridden/u)
    assert.deepEqual(controller.status(), { code: 'ok', prefs: { enabled: true, systemInput: false, dangerFullAccess: false } })
    assert.equal(fake.store.get(CUA_SWITCH_ROW)!.options.config, undefined)
  })
})
