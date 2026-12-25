import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID,
  SUBAGENT_MODEL_SELECTION_MODULE,
  SUBAGENT_MODEL_SELECTION_ROW_ID,
  mountSubagentModelSelectionRow,
  needsSubagentModelSelection,
} from '../dist/src/presets/host-rows.js'
import type { HostContext, LoaderEntry, LoaderRowOptions, Logger } from '../src/host.js'

/** 老版 standard 声明里的 delegation 分组（dsh-v0.2.0-rc.1 standard.patch.yml:88-96 的形状）。 */
const DELEGATION = {
  id: 'delegation',
  name: 'cordis:group',
  group: true,
  isolate: { workflowEngine: true },
  config: [
    { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
    {
      id: 'tool-subagent',
      name: '@deepseek-ai/dsh-tool-subagent',
      config: { provider: 'spawn', toolName: 'subagent', modelSelectionSettings: true, backgroundMode: 'continuable' },
    },
    { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork' } },
  ],
}

const NEED = /preset 声明需要 subagentModelSelection 服务但宿主未提供，会话可能无法创建/u

function logger(): Logger & { warnings: string[]; infos: string[] } {
  const warnings: string[] = []
  const infos: string[] = []
  return { warnings, infos, warn: message => warnings.push(String(message)), info: message => infos.push(String(message)) }
}

interface FakeEntry {
  id: string
  disabled?: boolean
  options: LoaderRowOptions
}

/** 官方行：在 bundle 层的 include 树里，所以完整 id 带前缀，options.id 是树内 id。 */
function officialRow(disabled = false): FakeEntry {
  return {
    id: `include:${SUBAGENT_MODEL_SELECTION_ROW_ID}`,
    disabled,
    options: { id: SUBAGENT_MODEL_SELECTION_ROW_ID, name: SUBAGENT_MODEL_SELECTION_MODULE },
  }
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

/** ctx 上服务的样子：auto = 宿主语义（树里有该模块的行就有服务）；none = 挂上的行没有生效。 */
type ServiceMode = 'auto' | 'none'

interface FakeLoader {
  entries(): Iterable<LoaderEntry>
  create?(options: LoaderRowOptions): Promise<string>
  remove?(id: string): void
}

/** 假宿主 ctx 的形状（缺 create/remove/effect 的用例故意留空）。 */
interface FakeCtx {
  loader: FakeLoader
  effect?(fn: () => () => void): () => void
  get(name: string): unknown
}

/** 假宿主 ctx：loader + effect（记录 disposer）+ get('subagentModelSelection')。 */
function fakeCtx(options: {
  entries?: FakeEntry[]
  createThrows?: boolean
  service?: ServiceMode
  loader?: FakeLoader
  noEffect?: boolean
  entriesThrow?: boolean
} = {}) {
  const fake = options.loader === undefined ? fakeLoader(options.entries, { createThrows: options.createThrows }) : undefined
  const effects: Array<() => void> = []
  const serviceMode = options.service ?? 'auto'
  const ctx: FakeCtx = {
    loader: options.loader
      ?? (options.entriesThrow ? { entries: () => { throw new Error('loader not ready') } } : fake!.loader),
    get: (name: string) => {
      if (name !== 'subagentModelSelection' || serviceMode === 'none') return undefined
      // 自带 loader 的用例走不到「查服务」这一步；fake loader 时按树里有没有该模块的行来回答。
      if (fake === undefined) return {}
      return [...fake.loader.entries()].some(entry => entry.options?.name === SUBAGENT_MODEL_SELECTION_MODULE) ? {} : undefined
    },
  }
  if (!options.noEffect) {
    ctx.effect = (fn: () => () => void) => {
      effects.push(fn())
      return () => {}
    }
  }
  return {
    ctx,
    effects,
    ...(fake ?? { created: [], removed: [], store: new Map<string, FakeEntry>() }),
  }
}

test('needsSubagentModelSelection: only a tool-subagent row with config.modelSelectionSettings === true counts, groups included', () => {
  // 实测形状：tool-subagent 行在分组行里。
  assert.equal(needsSubagentModelSelection([
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'x' } },
    DELEGATION,
  ]), true)
  // 更深的嵌套同样能看到。
  assert.equal(needsSubagentModelSelection([{ id: 'outer', name: 'cordis:group', group: true, config: [DELEGATION] }]), true)
  // 只有同模块、不带该键的行（tool-subagent-fork）不算。
  assert.equal(needsSubagentModelSelection([{ ...DELEGATION, config: [DELEGATION.config[0], DELEGATION.config[2]] }]), false)
  // 严格相等：字符串、数字、改名后的键都不算。
  for (const config of [{ modelSelectionSettings: 'true' }, { modelSelectionSettings: 1 }, { modelSelection: true }, {}]) {
    assert.equal(needsSubagentModelSelection([{ id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config }]), false)
  }
  assert.equal(needsSubagentModelSelection([{ id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent' }]), false)
  // 别的模块带同样的键不算。
  assert.equal(needsSubagentModelSelection([
    { id: 'x', name: '@deepseek-ai/dsh-tool-subagent-control', config: { modelSelectionSettings: true } },
  ]), false)
  // 读不出、形状不符：一律不需要，不抛错。
  for (const plugins of [undefined, null, 'x', {}, [], [null, 7, 'x', undefined]]) {
    assert.equal(needsSubagentModelSelection(plugins), false)
  }
  // 非分组的行即使 config 是数组也不下钻（与 applyRowPatches 同法）。
  assert.equal(needsSubagentModelSelection([{ id: 'x', name: 'y', config: [DELEGATION] }]), false)
})

test('mount: with no official row it creates exactly one dsh-imi row owned by the fiber lifetime', async () => {
  const log = logger()
  const fake = fakeCtx()
  await mountSubagentModelSelectionRow({ ctx: fake.ctx as unknown as HostContext, logger: log })

  assert.deepEqual(fake.created, [{ id: DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID, name: SUBAGENT_MODEL_SELECTION_MODULE }])
  assert.equal('config' in fake.created[0]!, false)
  assert.equal(fake.effects.length, 1)
  assert.deepEqual(log.warnings, [])
  assert.match(log.infos.join('\n'), new RegExp(`subagentModelSelection.*${DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID}`, 'u'))

  // dsh-imi fiber 卸载：只移除自己挂的行，且幂等。
  fake.effects[0]!()
  fake.effects[0]!()
  assert.deepEqual(fake.removed, [DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID])
})

test('mount: an official row is left alone; a disabled one warns because presets need the service', async () => {
  for (const disabled of [false, true]) {
    const log = logger()
    const fake = fakeCtx({ entries: [officialRow(disabled)] })
    await mountSubagentModelSelectionRow({ ctx: fake.ctx as unknown as HostContext, logger: log })

    assert.deepEqual(fake.created, [])
    assert.equal(fake.effects.length, 0)
    assert.equal(fake.store.has(SUBAGENT_MODEL_SELECTION_ROW_ID), true)
    assert.deepEqual(log.infos, [])
    assert.equal(log.warnings.length, disabled ? 1 : 0)
    if (disabled) {
      assert.match(log.warnings[0]!, NEED)
      assert.match(log.warnings[0]!, /官方行已禁用/u)
    }
  }
})

test('mount: the official row is matched by tree-local id and module name together', async () => {
  const log = logger()
  // 同 id 不同模块名、同模块名不同 id：都不是官方行，照常补挂。
  const lookalikes: FakeEntry[] = [
    { id: 'include:subagent-model-selection-settings', options: { id: SUBAGENT_MODEL_SELECTION_ROW_ID, name: '@other/module' } },
    { id: 'include:mine', options: { id: 'mine', name: SUBAGENT_MODEL_SELECTION_MODULE } },
  ]
  for (const lookalike of lookalikes) {
    const fake = fakeCtx({ entries: [lookalike] })
    await mountSubagentModelSelectionRow({ ctx: fake.ctx as unknown as HostContext, logger: log })
    assert.deepEqual(fake.created.map(row => row.id), [DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID])
  }
  assert.deepEqual(log.warnings, [])
})

test('mount: every way of not providing the service warns once, leaves no dsh-imi row behind, and never rejects', async () => {
  /** [说明, warn 里的原因, 用例]；rowIds = 用例的 loader 里现有的行 id。 */
  const cases: Array<[string, RegExp, () => { ctx: unknown; log: ReturnType<typeof logger>; rowIds: () => string[]; removed: string[] }]> = [
    ['loader cannot create', /宿主不能在运行时挂载该行/u, () => {
      const log = logger()
      const fake = fakeCtx()
      const ctx: FakeCtx = { loader: { entries: fake.ctx.loader.entries }, get: fake.ctx.get, effect: fake.ctx.effect }
      return { ctx, log, rowIds: () => [], removed: [] }
    }],
    ['host without effect', /宿主不能在运行时挂载该行/u, () => {
      const fake = fakeCtx({ noEffect: true })
      return { ctx: fake.ctx, log: logger(), rowIds: () => [...fake.store.values()].map(entry => entry.options.id as string), removed: fake.removed }
    }],
    ['loader entries throw', /读取宿主的行失败/u, () => {
      const fake = fakeCtx({ entriesThrow: true })
      return { ctx: fake.ctx, log: logger(), rowIds: () => [], removed: [] }
    }],
    ['create throws', /挂载失败：EntryValidationError/u, () => {
      const fake = fakeCtx({ createThrows: true })
      return { ctx: fake.ctx, log: logger(), rowIds: () => [...fake.store.values()].map(entry => entry.options.id as string), removed: fake.removed }
    }],
    ['created row does not provide the service', /挂上的行未生效/u, () => {
      const fake = fakeCtx({ service: 'none' })
      return { ctx: fake.ctx, log: logger(), rowIds: () => [...fake.store.values()].map(entry => entry.options.id as string), removed: fake.removed }
    }],
  ]
  for (const [label, reason, make] of cases) {
    const made = make()
    await mountSubagentModelSelectionRow({ ctx: made.ctx as unknown as HostContext, logger: made.log })

    assert.equal(made.log.warnings.length, 1, label)
    assert.match(made.log.warnings[0]!, NEED, label)
    assert.match(made.log.warnings[0]!, reason, label)
    assert.deepEqual(made.log.infos, [], label)
    assert.equal(made.rowIds().includes(DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID), false, label)
  }
  // 没生效的行是被主动收回的。
  const ineffective = cases[4][2]()
  await mountSubagentModelSelectionRow({ ctx: ineffective.ctx as unknown as HostContext, logger: ineffective.log })
  assert.deepEqual(ineffective.removed, [DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID])
})
