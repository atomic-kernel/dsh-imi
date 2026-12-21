// render 单测共用夹具（不是测试文件本身）：render 现在产出部件（BubblePart[]），
// 既有用例断言的是整块文本——这里把结果折回一条文本（与 backends/shared 的最小文本形态同口径），
// 用例的字符串期望不动。需要断言媒体部件的用例直接 import render。

import { render } from '../dist/src/output/render.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import type { Block } from '../src/output/blocks.js'
import type { ReadableFn, RenderPrefs } from '../src/output/render.js'

/** render 的文本视图：纯文本块就是它原本的字符串；媒体部件显示为占位文本。 */
export function renderText(block: Block, prefs: RenderPrefs, readable?: ReadableFn): string {
  return bubbleToText(render(block, prefs, readable))
}
