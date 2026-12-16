// input 单测共享 FakeHost（不是测试文件本身）。不启 DSH、不写 HOME、无真实 timer/sleep。

import { createInputController } from '../dist/input/index.js'

export function createHost(overrides = {}) {
  const calls = []
  const warnings = []
  const record = (entry) => { calls.push(entry); return entry }

  const agent = {
    status: 'idle',
    steer(message) {
      record({ type: 'steer', message })
      if (state.steerThrows) throw new Error('steer boom')
    },
    followup(message) {
      record({ type: 'followup', message })
      if (state.followupThrows) throw new Error('followup boom')
    },
    cancel(cause) {
      record({ type: 'cancel', cause })
      if (state.cancelThrows) throw new Error('cancel boom')
    },
  }

  const fields = {
    hasSession: true,
    sessionId: 's-1',
    cwd: '/work',
    nextCwd: '/work',
    model: { provider: 'deepseek-official', model: 'deepseek-flash' },
    effort: 'high',
    permission: 'workspace-write',
    running: false,
  }

  const prefs = {
    showTools: { pattern: /.*/, maxArgLines: 1 },
    showToolsResult: { pattern: /.*/, maxResultLines: 20 },
    showThinking: { enabled: true, maxLines: 3, maxWidth: 60 },
    showCompactSummary: { maxLines: 3 },
    showSubagentResult: true,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
    markdown: false,
  }

  const state = {
    active: agent,
    inputBeginResult: true,
    sendRealtimeResult: true,
    interactionsActive: false,
    interactionConsumed: true,
    interactionThrows: false,
    ensureFails: false,
    steerThrows: false,
    followupThrows: false,
    cancelThrows: false,
    skillsList: [],
    skillsGetResult: undefined,
    skillsListThrows: false,
    skillsGetThrows: false,
    executeResult: { commandId: 'c-1', result: { kind: 'success', text: '宿主输出' } },
    executeThrows: false,
    presetAvailable: true,
    presetList: [
      { id: 'standard', order: 1 },
      { id: 'minimal', order: 3 },
    ],
    presetCurrent: 'standard',
    results: {
      prepareNew: { code: 'ok', cwd: '/work' },
      setPreset: { code: 'same', id: 'standard', saved: true },
      resume: { code: 'ok', id: 's-2' },
      listSessions: { code: 'ok', items: [{ index: 1, id: 's-1', name: '工作', cwd: '/work', current: true }] },
      setModel: { code: 'ok', provider: 'deepseek-official', model: 'deepseek-flash' },
      setReasoning: { code: 'ok', effort: 'high' },
      setPermission: { code: 'ok', name: 'workspace-write' },
    },
    fields,
    prefs,
  }

  const session = {
    currentAgent: () => state.active,
    isRunning: () => state.active !== null && state.active.status === 'running',
    ensureSession: async () => {
      record({ type: 'ensureSession' })
      if (state.ensureFails) throw new Error('会话不可用')
      state.active = agent
      return agent
    },
    statusFields: () => fields,
    prepareNew: async (path) => {
      record({ type: 'prepareNew', path })
      return state.results.prepareNew
    },
    resume: async (target) => {
      record({ type: 'resume', target })
      return state.results.resume
    },
    listSessions: async (window) => {
      record({ type: 'listSessions', window })
      return state.results.listSessions
    },
    setModel: async (provider, model) => {
      record({ type: 'setModel', provider, model })
      return state.results.setModel
    },
    setReasoning: async (effort) => {
      record({ type: 'setReasoning', effort })
      return state.results.setReasoning
    },
    setPermission: async (name) => {
      record({ type: 'setPermission', name })
      return state.results.setPermission
    },
    setOutputInterval: async (sec) => record({ type: 'setOutputInterval', sec }),
    presetList: async () => {
      record({ type: 'presetList' })
      return state.presetList
    },
    presetCurrent: () => state.presetCurrent,
    presetAvailable: () => state.presetAvailable,
    setPreset: async (id) => {
      record({ type: 'setPreset', id })
      return state.results.setPreset
    },
    prefsSnapshot: () => prefs,
    setShowTools: (pattern, maxArgLines) => record({ type: 'setShowTools', pattern, maxArgLines }),
    setShowToolsResult: (pattern, maxResultLines) => record({ type: 'setShowToolsResult', pattern, maxResultLines }),
    setShowThinking: (enabled, maxLines, maxWidth) => record({ type: 'setShowThinking', enabled, maxLines, maxWidth }),
    setShowCompactSummary: (maxLines) => record({ type: 'setShowCompactSummary', maxLines }),
    setShowSubagentResult: (on) => record({ type: 'setShowSubagentResult', on }),
    listRewind: async () => {
      record({ type: 'listRewind' })
      return state.results.listRewind ?? { code: 'no-session' }
    },
    rewind: async (index) => {
      record({ type: 'rewind', index })
      return state.results.rewind ?? { code: 'ok', id: 's-rewind', receipt: 'message' }
    },
    forkSession: async () => {
      record({ type: 'forkSession' })
      return state.results.forkSession ?? { code: 'ok', id: 's-fork' }
    },
    treeList: async (spec) => {
      record({ type: 'treeList', spec })
      return state.results.treeList ?? { code: 'ok', tree: {
        currentId: 's-1',
        count: 1,
        rootId: 's-1',
        rootCwd: '/work',
        totalRows: 0,
        currentLine: null,
        rows: [],
        branches: new Map(),
      } }
    },
    treeRewind: async (lineNo) => {
      record({ type: 'treeRewind', lineNo })
      return state.results.treeRewind ?? { code: 'ok', id: 's-tree', receipt: 'reply' }
    },
  }

  const output = {
    inputBegin: (id, options) => {
      record({ type: 'inputBegin', id, options })
      return state.inputBeginResult
    },
    noteDirectWake: (id) => record({ type: 'noteDirectWake', id }),
    clearDirectWake: (id) => record({ type: 'clearDirectWake', id }),
    inputDeliveryFailed: (id, reason) => record({ type: 'inputDeliveryFailed', id, reason }),
    sendRealtime: async (text) => {
      record({ type: 'sendRealtime', text })
      return state.sendRealtimeResult
    },
    currentCtx: () => ({ used: 13000, window: 64000 }),
    setOutputInterval: (sec) => record({ type: 'setOutputInterval', sec }),
  }

  const interactions = {
    isActive: () => state.interactionsActive,
    handleInput: async (text) => {
      record({ type: 'interactionInput', text })
      if (state.interactionThrows) throw new Error('interaction boom')
      return state.interactionConsumed
    },
    reset: () => record({ type: 'interactionReset' }),
  }

  const ctx = {
    commands: {
      execute: async (...args) => {
        record({ type: 'execute', args })
        if (state.executeThrows) throw new Error('execute boom')
        return state.executeResult
      },
    },
    llm: {
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'myds', name: 'MYDS' },
      ],
      listModels: async (provider) => {
        if (provider === 'deepseek-official') {
          return [{ provider, id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }]
        }
        if (provider === 'myds') {
          return [{ provider, id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }]
        }
        return []
      },
    },
    skills: {
      list: async (view) => {
        record({ type: 'skillsList', view })
        if (state.skillsListThrows) throw new Error('list boom')
        return state.skillsList
      },
      get: async (name, view) => {
        record({ type: 'skillsGet', name, view })
        if (state.skillsGetThrows) throw new Error('get boom')
        return typeof state.skillsGetResult === 'function' ? state.skillsGetResult(name) : state.skillsGetResult
      },
    },
  }

  const logger = {
    warn: (...args) => { warnings.push(args) },
    info: () => {},
    debug: () => {},
  }

  const presentation = {
    formatCtx: (used, window) => {
      if (!Number.isFinite(used) || !Number.isFinite(window) || window <= 0) return '--/-- (--%)'
      return `${Math.round(used / 1000)}k/${Math.round(window / 1000)}k (${Math.round((used / window) * 100)}%)`
    },
  }

  Object.assign(state, overrides.state)
  Object.assign(fields, overrides.fields)
  Object.assign(prefs, overrides.prefs)
  if (overrides.results) Object.assign(state.results, overrides.results)
  if (overrides.session) Object.assign(session, overrides.session)
  if (overrides.output) Object.assign(output, overrides.output)
  if (overrides.ctx) Object.assign(ctx, overrides.ctx)
  if (overrides.presentation) Object.assign(presentation, overrides.presentation)

  const controller = createInputController({ ctx, logger, session, output, interactions, presentation })

  return {
    controller,
    calls,
    warnings,
    agent,
    fields,
    prefs,
    session,
    output,
    interactions,
    ctx,
    logger,
    presentation,
    state,
    sends: () => calls.filter(call => call.type === 'sendRealtime').map(call => call.text),
    types: () => calls.map(call => call.type),
    setRunning(running = true) {
      agent.status = running ? 'running' : 'idle'
      fields.running = running
    },
    setNoSession() {
      state.active = null
      fields.hasSession = false
    },
  }
}
