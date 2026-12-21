// Bubble 的最小文本形态（backend-contract §1/§16；backends/README §5）：
// 尚未实现媒体上传的 backend 用它把核心给的逻辑气泡降级成一条文本照常发送。
// 媒体部件原位换成占位文本（合同 §1 的降级规则）；这个阶段不记日志——占位文本本身就是
// 用户可见的信号，真实上传失败的原因由实现上传的 backend 自己记。

import { basename } from 'node:path'
import type { Bubble, BubblePart } from '../../../src/backends.js'

/** 纯文本气泡：核心 `src/backends.ts` 同名函数的 1 行副本（backend 不值 import 核心运行时模块，纯类型 import 允许）。 */
export function textBubble(text: string): Bubble {
  return [{ type: 'text', text }]
}

/** 媒体部件（image / file）的占位文本：图片无名字，文件取 name，缺省 basename(path)。合同 §1 的降级规则，实现了上传的 backend 原位替换时复用。 */
export function mediaPlaceholder(part: Exclude<BubblePart, { type: 'text' }>): string {
  return part.type === 'image' ? '[图片 未发送]' : `[文件 ${part.name ?? basename(part.path)} 未发送]`
}

/**
 * 一条逻辑气泡降级成一条文本：text 部件原样，媒体部件换成占位，按 `\n` 连接。
 * 调用方（核心）保证不出现连续 text 部件，所以相邻两项之间总有媒体或什么都没有。
 */
export function bubbleToText(bubble: Bubble): string {
  return bubble.map(part => (part.type === 'text' ? part.text : mediaPlaceholder(part))).join('\n')
}
