// session 单测共享 harness：fake ctx/services/output/temp dirs。不是测试文件。
// 不 import 生产 session 之外的模块；实际 output machine 只在 switch 集成测试里用。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-imi-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function makeAgent({
  id = 's1',
  cwd = '/work',
  status = 'idle',
  selection = { provider: 'p', model: 'm', reasoningEffort: 'high' },
  permission = 'workspace-write',
} = {}) {
  const ops = { selects: [], cancels: [] }
  let currentStatus = status
  let currentSelection = selection === null ? null : { ...selection }
  const session = { id, header: { cwd } }
  const agent = {
    ops,
    session,
    get status() { return currentStatus },
    set status(value) { currentStatus = value },
    model: {
      current() { return currentSelection === null ? undefined : { ...currentSelection } },
      select(value) {
        currentSelection = { ...value }
        ops.selects.push({ ...value })
      },
    },
    cancel(cause) {
      ops.cancels.push(cause)
      if (currentStatus === 'running') currentStatus = 'idle'
    },
  }
  return {
    agent,
    session,
    ops,
    get selection() { return currentSelection === null ? null : { ...currentSelection } },
    set selection(value) { currentSelection = value },
    get permission() { return permission },
    set permission(value) { permission = value },
  }
}

export function makeHandle(agent, { dispose, disposeFails = false } = {}) {
  let disposed = 0
  return {
    agent,
    get disposed() { return disposed },
    async dispose() {
      disposed += 1
      if (disposeFails) throw new Error('dispose failed')
      if (typeof dispose === 'function') await dispose()
    },
  }
}

export function makeOutput({ attachFails = false } = {}) {
  const calls = []
  return {
    calls,
    resetOutputState() { calls.push('reset') },
    beginInputLossBatch() { calls.push('begin') },
    endInputLossBatch() { calls.push('end') },
    attachMainAgent(agent) {
      calls.push('attach')
      if (attachFails) throw new Error('attach failed')
    },
  }
}

/**
 * M4：marker 事件 → fake output 批量丢弃括号的同步消费（等价事件循环的
 * marker 分发；Begin/End 直调 fake output，保持 call-sequence 断言形状）。
 */
export function markerPump(output) {
  return (event) => {
    if (event?.type === 'marker' && event.marker === 'BeginLoss') output.beginInputLossBatch()
    if (event?.type === 'marker' && event.marker === 'EndLoss') output.endInputLossBatch()
  }
}

export function makeCtx(overrides = {}) {
  const warnings = []
  const ctx = {
    logger: {
      warn: (message) => warnings.push(message),
      debug: () => {},
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
    },
    permissionPresets: {
      names: ['workspace-write', 'danger-full-access'],
      defaultPreset: 'workspace-write',
      resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      set: () => {},
      current: () => 'workspace-write',
    },
    workingDirectory: { get: () => '/work' },
    llm: {
      resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
      resolveCallConfig: async config => config,
    },
    sessionPersistence: {
      list: async () => [],
      open: async () => {
        throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
      },
    },
    agents: {
      create: async () => {
        throw new Error('not configured')
      },
      resume: async () => {
        throw new Error('not configured')
      },
      get: () => undefined,
    },
    ...overrides,
  }
  ctx.warnings = warnings
  return ctx
}
