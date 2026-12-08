// 窗口级 /show-* 显示偏好（内存，不持久化）。
// presentation 的 render 只消费完整 Prefs 快照；pattern 由 input 编译成无 g/y 的 RegExp。
// 默认值：showTools /.*/、1 行；showToolsResult /.*/、20 行；showThinking on、20 行；
// showCompact off；showSubagentResult on；宽度/分隔/markdown 来自 config。

import {
  DEFAULT_ARGS_LINE_WIDTH,
  DEFAULT_MARKDOWN,
  DEFAULT_SEPARATOR,
  DEFAULT_TEXT_RESULTS_LINE_WIDTH,
  DEFAULT_TOOL_RESULTS_LINE_WIDTH,
  MIN_WIDTH,
} from '../output/format.mjs'

const DEFAULT_PATTERN = /.*/

function width(value, fallback) {
  return Number.isSafeInteger(value) && value >= MIN_WIDTH ? value : fallback
}

function snapshotOf(prefs) {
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
    }),
    showCompact: prefs.showCompact,
    showSubagentResult: prefs.showSubagentResult,
    argsLineWidth: prefs.argsLineWidth,
    toolResultsLineWidth: prefs.toolResultsLineWidth,
    textResultsLineWidth: prefs.textResultsLineWidth,
    separator: prefs.separator,
    markdown: prefs.markdown,
  })
}

/**
 * @param {{argsLineWidth?:number, toolResultsLineWidth?:number,
 *   textResultsLineWidth?:number, separator?:string, markdown?:boolean}} [config]
 * @returns {{snapshot:()=>object, setShowTools:Function, setShowToolsResult:Function,
 *   setShowThinking:Function, setShowCompact:Function, setShowSubagentResult:Function}}
 */
export function createDisplayPrefs(config = {}) {
  const prefs = {
    showTools: { pattern: DEFAULT_PATTERN, maxArgLines: 1 },
    showToolsResult: { pattern: DEFAULT_PATTERN, maxResultLines: 20 },
    showThinking: { enabled: true, maxLines: 20 },
    showCompact: false,
    showSubagentResult: true,
    argsLineWidth: width(config.argsLineWidth, DEFAULT_ARGS_LINE_WIDTH),
    toolResultsLineWidth: width(config.toolResultsLineWidth, DEFAULT_TOOL_RESULTS_LINE_WIDTH),
    textResultsLineWidth: width(config.textResultsLineWidth, DEFAULT_TEXT_RESULTS_LINE_WIDTH),
    separator: typeof config.separator === 'string' ? config.separator : DEFAULT_SEPARATOR,
    markdown: config.markdown === true ? true : DEFAULT_MARKDOWN,
  }

  return {
    snapshot: () => snapshotOf(prefs),
    setShowTools(pattern, maxArgLines) {
      prefs.showTools = { pattern, maxArgLines }
    },
    setShowToolsResult(pattern, maxResultLines) {
      prefs.showToolsResult = { pattern, maxResultLines }
    },
    setShowThinking(enabled, maxLines) {
      prefs.showThinking = { enabled: Boolean(enabled), maxLines }
    },
    setShowCompact(on) {
      prefs.showCompact = Boolean(on)
    },
    setShowSubagentResult(on) {
      prefs.showSubagentResult = Boolean(on)
    },
  }
}
