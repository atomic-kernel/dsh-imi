/**
 * 内容型工具的视图接口（tool-renderers §4.2）。工具文件只做字段提取与规则判断；
 * 预算、宽度、markdown 包裹、拼接由 content.ts 的适配器统一执行。
 */

import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

export interface HeaderField { text: string; code?: boolean; truncate?: boolean }
// code：markdown 下用行内代码（标识符）；truncate：按 argsLineWidth 截断。apply_patch 的多路径由其视图先逐个截断再合成一个 code 字段。
export interface ContentSegment { title?: string; lines: string[]; lang: 'diff' | 'text' }
// title：markdown 下单独成行并用行内代码的文件行（apply_patch）；lines：已含 -/+/○ 等前缀的内容行。
// 内容段扁平化后先到先得占同一额度，title 行本身也占一行额度（apply_patch.md §4）。
export interface ToolView {
  header: { fields: HeaderField[]; sep?: string }          // sep 默认 ", "；subagent 用 " · "
  content?: ContentSegment[]                                 // 多段按显示顺序先到先得占同一预算
  resultText?: string                                        // 并入成功时放在内容后的确认句/状态句（已按取舍规则处理，可多行）
}
export interface BubbleView { content?: ContentSegment[]; fileLines?: string[]; status?: string }
// 结果气泡正文：content 占预算且受正则控制（goal 工具）；fileLines 不占额度、不受正则控制、不截断，markdown 下每行行内代码（apply_patch）；status 为不占额度的状态句。
export interface ContentTool {
  /** result 为 undefined = 调用气泡或并入失败（失败时只取调用头）；有 result = 并入成功。返回 undefined = 调用退回通用渲染。 */
  view(argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs): ToolView | undefined
  /**
   * 并入成功时的结果文本（确认句/状态句取舍）；返回 undefined = 结果退回通用渲染。
   * 未定义时取 `view(...).resultText`（视图未命中时结果同样退回通用渲染，没有 resultText 时不追加）。
   */
  resultText?(result: ToolResult, prefs: RenderPrefs): string | undefined
  /** 结果气泡（没并入结果）正文；缺省 = 宿主正文（空时 `(no output)`）。 */
  bubble?(result: ToolResult, argsRaw: string | undefined, prefs: RenderPrefs): BubbleView | undefined
}
