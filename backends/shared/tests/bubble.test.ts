// backends/shared bubble helper：最小切换的文本降级形态（backend-contract §1；backends/README §5）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { bubbleToText, mediaPlaceholder, textBubble } from '../src/bubble.js'

test('bubble: textBubble wraps one text part', () => {
  assert.deepEqual(textBubble('hi'), [{ type: 'text', text: 'hi' }])
})

test('bubble: bubbleToText keeps text parts verbatim and degrades media to placeholders joined by newlines', () => {
  assert.equal(bubbleToText(textBubble('a\nb')), 'a\nb')
  assert.equal(bubbleToText([{ type: 'text', text: '前' }, { type: 'image', path: '/tmp/a.png', name: '图' }, { type: 'text', text: '后' }]), '前\n[图片 未发送]\n后')
  assert.equal(bubbleToText([{ type: 'file', path: '/tmp/report.pdf', name: 'report.pdf' }]), '[文件 report.pdf 未发送]')
  assert.equal(bubbleToText([{ type: 'file', path: '/tmp/dir/report v2.pdf' }]), '[文件 report v2.pdf 未发送]')
  assert.equal(bubbleToText([]), '')
})

test('bubble: mediaPlaceholder is the contract §1 text for one media part', () => {
  assert.equal(mediaPlaceholder({ type: 'image', path: '/tmp/a.png' }), '[图片 未发送]')
  assert.equal(mediaPlaceholder({ type: 'file', path: '/tmp/dir/report v2.pdf' }), '[文件 report v2.pdf 未发送]')
  assert.equal(mediaPlaceholder({ type: 'file', path: '/x', name: 'n.txt' }), '[文件 n.txt 未发送]')
})
