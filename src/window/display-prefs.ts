// 窗口级 /show-* 显示偏好。内存状态；持久化由 session controller 写入
// ~/.dsh-imi/window.json（本模块只负责序列化/校验字段）。
// presentation 的 render 只消费完整 Prefs 快照；pattern 由 input 编译成无 g/y 的 RegExp。
// 默认值：showTools /.*/、1 行；showToolsResult /.*/、3 行；showThinking on、3 行、60 字符；
// showCompactSummary 3 行；showSubagentResult on；宽度/分隔/markdown 来自 config。

import {
  DEFAULT_ARGS_LINE_WIDTH,
  DEFAULT_COMPACT_SUMMARY_LINES,
  DEFAULT_MARKDOWN,
  DEFAULT_SEPARATOR,
  DEFAULT_TEXT_RESULTS_LINE_WIDTH,
  DEFAULT_THINKING_LINES,
  DEFAULT_THINKING_WIDTH,
  DEFAULT_TOOL_ARG_LINES,
  DEFAULT_TOOL_RESULT_LINES,
  DEFAULT_TOOL_RESULTS_LINE_WIDTH,
  positiveWidth,
} from '../output/format.js'
import type { RenderPrefs } from '../output/render.js'

const DEFAULT_PATTERN = /.*/

interface ShowToolsState { pattern: RegExp; maxArgLines: number }
interface ShowToolsResultState { pattern: RegExp; maxResultLines: number }
interface ShowThinkingState { enabled: boolean; maxLines: number; maxWidth: number }
interface ShowCompactSummaryState { maxLines: number }

interface DisplayState {
  showTools: ShowToolsState
  showToolsResult: ShowToolsResultState
  showThinking: ShowThinkingState
  showCompactSummary: ShowCompactSummaryState
  showSubagentResult: boolean
  argsLineWidth: number
  toolResultsLineWidth: number
  textResultsLineWidth: number
  separator: string
  markdown: boolean
}

/** persistedOf 产物（window.json 写入面）。 */
export interface PersistedWindowPrefs {
  showTools: { pattern: string; maxArgLines: number }
  showToolsResult: { pattern: string; maxResultLines: number }
  showThinking: { enabled: boolean; maxLines: number; maxWidth: number }
  showCompactSummary: { maxLines: number }
  showSubagentResult: boolean
}

export interface DisplayPrefsConfig {
  argsLineWidth?: number
  toolResultsLineWidth?: number
  textResultsLineWidth?: number
  separator?: string
  markdown?: boolean
}

export interface DisplayPrefs {
  snapshot(): RenderPrefs
  persisted(): PersistedWindowPrefs
  applyPersisted(raw: unknown): void
  setShowTools(pattern: RegExp, maxArgLines: number): void
  setShowToolsResult(pattern: RegExp, maxResultLines: number): void
  setShowThinking(enabled: boolean, maxLines: number, maxWidth: number): void
  setShowCompactSummary(maxLines: number): void
  setShowSubagentResult(on: unknown): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Persisted patterns are regex sources; invalid/missing values keep the current pattern. */
function patternOf(value: unknown): RegExp | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  try {
    return new RegExp(value)
  } catch {
    return undefined
  }
}

function isLineLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -1
}

function snapshotOf(prefs: DisplayState): RenderPrefs {
  return Object.freeze({
    showTools: Object.freeze({
      pattern: prefs.showTools.pattern,
      maxArgLines: prefs.showTools.maxArgLines,
    }),
    showToolsResult: Object.freeze({
      pattern: prefs.showToolsResult.pattern,
      maxResultLines: prefs.showToolsResult.maxResultLines,
    }),
    showThinking: Object.freeze({
      enabled: prefs.showThinking.enabled,
      maxLines: prefs.showThinking.maxLines,
      maxWidth: prefs.showThinking.maxWidth,
    }),
    showCompactSummary: Object.freeze({ maxLines: prefs.showCompactSummary.maxLines }),
    showSubagentResult: prefs.showSubagentResult,
    argsLineWidth: prefs.argsLineWidth,
    toolResultsLineWidth: prefs.toolResultsLineWidth,
    textResultsLineWidth: prefs.textResultsLineWidth,
    separator: prefs.separator,
    markdown: prefs.markdown,
  })
}

/** The subset written to window.json; config-derived widths/separator/markdown stay in profile config. */
function persistedOf(prefs: DisplayState): PersistedWindowPrefs {
  return {
    showTools: {
      pattern: prefs.showTools.pattern.source,
      maxArgLines: prefs.showTools.maxArgLines,
    },
    showToolsResult: {
      pattern: prefs.showToolsResult.pattern.source,
      maxResultLines: prefs.showToolsResult.maxResultLines,
    },
    showThinking: {
      enabled: prefs.showThinking.enabled,
      maxLines: prefs.showThinking.maxLines,
      maxWidth: prefs.showThinking.maxWidth,
    },
    showCompactSummary: { maxLines: prefs.showCompactSummary.maxLines },
    showSubagentResult: prefs.showSubagentResult,
  }
}

/** Apply a persisted window object field-by-field; bad/missing fields keep the default. */
function applyWindowPrefs(prefs: DisplayState, raw: unknown): void {
  if (!isRecord(raw)) return

  if (isRecord(raw.showTools)) {
    const pattern = patternOf(raw.showTools.pattern)
    if (pattern !== undefined) prefs.showTools.pattern = pattern
    if (isLineLimit(raw.showTools.maxArgLines)) {
      prefs.showTools.maxArgLines = raw.showTools.maxArgLines
    }
  }

  if (isRecord(raw.showToolsResult)) {
    const pattern = patternOf(raw.showToolsResult.pattern)
    if (pattern !== undefined) prefs.showToolsResult.pattern = pattern
    if (isLineLimit(raw.showToolsResult.maxResultLines)) {
      prefs.showToolsResult.maxResultLines = raw.showToolsResult.maxResultLines
    }
  }

  if (isRecord(raw.showThinking)) {
    if (typeof raw.showThinking.enabled === 'boolean') {
      prefs.showThinking.enabled = raw.showThinking.enabled
    }
    if (isLineLimit(raw.showThinking.maxLines)) {
      prefs.showThinking.maxLines = raw.showThinking.maxLines
    }
    prefs.showThinking.maxWidth = positiveWidth(raw.showThinking.maxWidth, DEFAULT_THINKING_WIDTH)
  }

  if (isRecord(raw.showCompactSummary) && isLineLimit(raw.showCompactSummary.maxLines)) {
    prefs.showCompactSummary.maxLines = raw.showCompactSummary.maxLines
  }
  if (typeof raw.showSubagentResult === 'boolean') prefs.showSubagentResult = raw.showSubagentResult
}

/**
 * @returns 窗口级显示偏好控制器（快照/持久化/逐字段应用）。
 */
export function createDisplayPrefs(config: DisplayPrefsConfig = {}): DisplayPrefs {
  const prefs: DisplayState = {
    showTools: { pattern: DEFAULT_PATTERN, maxArgLines: DEFAULT_TOOL_ARG_LINES },
    showToolsResult: { pattern: DEFAULT_PATTERN, maxResultLines: DEFAULT_TOOL_RESULT_LINES },
    showThinking: { enabled: true, maxLines: DEFAULT_THINKING_LINES, maxWidth: DEFAULT_THINKING_WIDTH },
    showCompactSummary: { maxLines: DEFAULT_COMPACT_SUMMARY_LINES },
    showSubagentResult: true,
    argsLineWidth: positiveWidth(config.argsLineWidth, DEFAULT_ARGS_LINE_WIDTH),
    toolResultsLineWidth: positiveWidth(config.toolResultsLineWidth, DEFAULT_TOOL_RESULTS_LINE_WIDTH),
    textResultsLineWidth: positiveWidth(config.textResultsLineWidth, DEFAULT_TEXT_RESULTS_LINE_WIDTH),
    separator: typeof config.separator === 'string' ? config.separator : DEFAULT_SEPARATOR,
    markdown: config.markdown === true ? true : DEFAULT_MARKDOWN,
  }

  return {
    snapshot: () => snapshotOf(prefs),
    persisted: () => persistedOf(prefs),
    applyPersisted: (raw: unknown) => applyWindowPrefs(prefs, raw),
    setShowTools(pattern: RegExp, maxArgLines: number) {
      prefs.showTools = { pattern, maxArgLines }
    },
    setShowToolsResult(pattern: RegExp, maxResultLines: number) {
      prefs.showToolsResult = { pattern, maxResultLines }
    },
    setShowThinking(enabled: boolean, maxLines: number, maxWidth: number) {
      prefs.showThinking = { enabled: Boolean(enabled), maxLines, maxWidth: positiveWidth(maxWidth, DEFAULT_THINKING_WIDTH) }
    },
    setShowCompactSummary(maxLines: number) {
      prefs.showCompactSummary = { maxLines }
    },
    setShowSubagentResult(on: unknown) {
      prefs.showSubagentResult = Boolean(on)
    },
  }
}
