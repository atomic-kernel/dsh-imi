// 入站路由带媒体（media.md §4.2 / §6）：模态与命令无视 quote、命令必须恰好一个 text、/pending add 例外、
// 投递时 quote 的媒体一并入库；正文空 + 引用有内容 = 引用即输入（合同 §6：不加 `> `、原样投递）。
// 用 input-helpers 的 FakeHost（discardStaged 只记录路径，attachments 是假服务）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createHost, type FakeHost } from './input-helpers.js'
import type { Bubble, BubblePart } from '../src/backends.js'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
const image = (name?: string): BubblePart => ({ type: 'image', data: PNG, ...(name === undefined ? {} : { name }) })
const file = (path: string, name?: string): BubblePart => ({ type: 'file', path, ...(name === undefined ? {} : { name }) })
const text = (value: string): BubblePart => ({ type: 'text', text: value })
const staged = (path: string): Bubble => [file(path)]

const discards = (host: FakeHost): string[] => host.calls.filter(call => call.type === 'discardStaged').map(call => call.path)
const deliveries = (host: FakeHost) => host.calls.filter(call => call.type === 'steer' || call.type === 'followup')
const sends = (host: FakeHost): string[] => host.sends()
const admissions = (host: FakeHost): string[] => host.calls.map(call => call.type).filter(type => type === 'saveImage' || type === 'saveFileStream')

test('modal: an answer with media or several parts is invalid (empty answer); both bubbles’ staged files are discarded', async () => {
  const host = createHost({ state: { interactionsActive: true, interactionConsumed: true } })
  await host.controller.handleInput([text('允许'), image()], staged('/tmp/q.pdf'))
  await host.controller.handleInput([text('允'), text('许')], [text('> 引用')])
  assert.deepEqual(host.calls.filter(call => call.type === 'interactionInput').map(call => call.text), ['', ''])
  assert.deepEqual(discards(host), ['/tmp/q.pdf'])
  assert.deepEqual(admissions(host), []) // 媒体不入库
})

test('modal: a single text part is the answer; the quote (with its staged files) is ignored', async () => {
  const host = createHost({ state: { interactionsActive: true, interactionConsumed: true } })
  await host.controller.handleInput(' 允许 ', [file('/tmp/q.pdf')])
  assert.deepEqual(host.calls.filter(call => call.type === 'interactionInput').map(call => call.text), [' 允许 '])
  assert.deepEqual(discards(host), ['/tmp/q.pdf'])
})

test('command: attachments are rejected with [错误] 命令不接受附件。 and discarded, quote included', async () => {
  const host = createHost()
  await host.controller.handleInput([text('/status'), image()], staged('/tmp/q.pdf'))
  assert.deepEqual(sends(host), ['[错误] 命令不接受附件。'])
  assert.deepEqual(discards(host), ['/tmp/q.pdf'])
  assert.deepEqual(host.types(), ['discardStaged', 'sendRealtime'])
  assert.deepEqual(admissions(host), [])
})

test('command: a quote does not block the command; its staged files are discarded', async () => {
  const host = createHost()
  await host.controller.handleInput('/status', [file('/tmp/q.pdf'), file('/tmp/r.pdf')])
  assert.ok(host.types().includes('sendRealtime')) // /status 的回复
  assert.equal(host.types().includes('discardStaged'), true)
  assert.deepEqual(discards(host), ['/tmp/q.pdf', '/tmp/r.pdf'])
})

test('command detection: [image, "/status"] is an ordinary message, not a command', async () => {
  const host = createHost()
  await host.controller.handleInput([image(), text('/status')])
  assert.equal(deliveries(host).length, 1)
  assert.deepEqual(admissions(host), ['saveImage'])
})

test('quote-only: a whitespace-only bubble with a quoted image delivers just the image, unprefixed and admitted', async () => {
  const host = createHost()
  await host.controller.handleInput([text('  ')], [image('q.png')])
  assert.deepEqual(deliveries(host)[0]!.message.content, [
    { type: 'image', attachment: { attachmentId: 'sha256:echo', mediaType: 'image/png', bytes: 9, width: 1, height: 1 } },
  ])
  assert.deepEqual(admissions(host), ['saveImage'])
  assert.deepEqual(discards(host), [])
  assert.deepEqual(host.warnings, []) // 正文空 + 引用有内容是合法输入，不 warn
})

test('quote-only: a quoted text is delivered as the user message itself, without "> "; a command-looking quote is not a command', async () => {
  const host = createHost()
  await host.controller.handleInput([text('\u2005')], [text('引用')])
  await host.controller.handleInput([], [text('/status')])
  assert.deepEqual(deliveries(host).map(call => call.message.content), [[text('引用')], [text('/status')]])
  assert.equal(host.types().includes('execute'), false)
  assert.deepEqual(discards(host), [])
})

test('quote-only: text and image of the quote are delivered in order', async () => {
  const host = createHost()
  await host.controller.handleInput([], [text('引用'), image('q.png')])
  assert.deepEqual(deliveries(host)[0]!.message.content, [
    text('引用'),
    { type: 'image', attachment: { attachmentId: 'sha256:echo', mediaType: 'image/png', bytes: 9, width: 1, height: 1 } },
  ])
})

test('quote-only: a blank quoted text part is dropped and the quoted image still goes through', async () => {
  const host = createHost()
  await host.controller.handleInput([], [text(' \n'), image('q.png')])
  assert.deepEqual(deliveries(host)[0]!.message.content, [
    { type: 'image', attachment: { attachmentId: 'sha256:echo', mediaType: 'image/png', bytes: 9, width: 1, height: 1 } },
  ])
})

test('empty check: a bubble with no visible parts and a blank quote is dropped with a warning (both empty: a contract violation, nothing to discard)', async () => {
  for (const [bubble, quote] of [[[], [text(' \n')]], [[text('  ')], [text('\u2005')]]] as const) {
    const host = createHost()
    await host.controller.handleInput(bubble, quote)
    assert.deepEqual(host.calls, [], JSON.stringify([bubble, quote]))
    assert.deepEqual(host.warnings.map(warning => warning[0]), ['[dsh-imi:input] empty bubble and quote; ignored'], JSON.stringify([bubble, quote]))
  }
})

test('modal: an empty body with a quote is dropped silently — not an answer, no prompt; the quote’s files are discarded', async () => {
  const host = createHost({ state: { interactionsActive: true } })
  await host.controller.handleInput([], [text('引用'), file('/tmp/q.pdf')])
  assert.deepEqual(host.calls, [{ type: 'discardStaged', path: '/tmp/q.pdf' }])
  assert.deepEqual(host.warnings, []) // 模态下静默丢弃，不是合同违规
})

test('delivery: quote media is admitted in order — ["> 引用", image, "正文"]; text-only quote merges into one block', async () => {
  const host = createHost()
  await host.controller.handleInput([text('正文')], [text('引用'), image('q.png')])
  const message = deliveries(host)[0]!.message
  assert.deepEqual(message.content, [
    text('> 引用'),
    { type: 'image', attachment: { attachmentId: 'sha256:echo', mediaType: 'image/png', bytes: 9, width: 1, height: 1 } },
    text('正文'),
  ])
  const plain = createHost()
  await plain.controller.handleInput('正文', '引用')
  assert.deepEqual(deliveries(plain)[0]!.message.content, [text('> 引用\n正文')])
})

test('delivery: failed admissions are counted and reported once after the message is delivered', async () => {
  const host = createHost({ state: { saveImageThrows: true } })
  await host.controller.handleInput([text('看'), image(), image()])
  assert.deepEqual(deliveries(host)[0]!.message.content, [text('看\n[图片 #1: 未入库]\n[图片 #2: 未入库]')])
  assert.deepEqual(sends(host), ['[附件] 2 个附件未入库，已以文字占位交给模型。'])
})

test('/pending: list, remove and the bare command with attachments are ordinary commands → attachment error', async () => {
  for (const line of ['/pending list', '/pending remove 1', '/pending']) {
    const host = createHost({ state: { inTurn: true } })
    await host.controller.handleInput([text(line), image()])
    assert.deepEqual(sends(host), ['[错误] 命令不接受附件。'], line)
    assert.equal(deliveries(host).length, 0, line)
  }
})

test('/pending add with attachments: a gate rejection discards them and replies the gate text, not the attachment error', async () => {
  const host = createHost({ state: { inTurn: false } })
  await host.controller.handleInput([text('/pending add x'), file('/tmp/a.pdf')], staged('/tmp/q.pdf'))
  assert.deepEqual(sends(host), ['当前没有运行中的回合；/pending 在回合运行中排队。'])
  assert.deepEqual(discards(host), ['/tmp/q.pdf', '/tmp/a.pdf']) // quote 先删；handler 没交接 → 气泡的媒体也删
  assert.deepEqual(admissions(host), [])
})

test('/pending add without message text is not an add: attachments get the ordinary attachment error', async () => {
  const host = createHost({ state: { inTurn: true } })
  await host.controller.handleInput([text('/pending add'), file('/tmp/a.pdf')])
  assert.deepEqual(sends(host), ['[错误] 命令不接受附件。'])
  assert.deepEqual(discards(host), ['/tmp/a.pdf'])
})
