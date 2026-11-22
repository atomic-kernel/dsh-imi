// 窗口级 /show-* 显示偏好（内存，不持久化）。
// presentation 的 render 只消费完整 Prefs 快照；pattern 由 input 编译成无 g/y 的 RegExp。
// 默认值：showTools /.*\/1 行、showToolsResult /.*\/20 行、showThinking on/20 行、
// showCompact off、showSubagentResult on、toolArgMaxChars=config（默认 100）。

const DEFAULT_PATTERN = /.*/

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
    toolArgMaxChars: prefs.toolArgMaxChars,
  })
}

/**
 * @param {{toolArgMaxChars?:number}} [config]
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
    toolArgMaxChars: Number.isSafeInteger(config.toolArgMaxChars) && config.toolArgMaxChars >= 1
      ? config.toolArgMaxChars
      : 100,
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
