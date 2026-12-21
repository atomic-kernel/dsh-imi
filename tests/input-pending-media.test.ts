// /pending [add] 带媒体与 /pending list 出图（media.md §4.5）：admission 后排队、QueuedMeta 登记、列表气泡。
// 用 input-helpers 的 FakeHost：attachments 是假服务（imageHostPath 可编程），文件部件用真实临时文件走 createReadStream。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHost, type FakeHost, type HostCall } from './input-helpers.js'
import type { Bubble } from '../src/backends.js'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
const image = (name?: string) => ({ type: 'image' as const, data: PNG, ...(name === undefined ? {} : { name }) })
const text = (value: string) => ({ type: 'text' as const, text: value })
const echo = { attachmentId: 'sha256:echo', mediaType: 'image/png', bytes: 9, width: 1, height: 1 }

function tempPdf(t: { after(fn: () => unknown): unknown }): string {
  const dir = mkdtempSync(join(tmpdir(), 'imi-pending-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'a.pdf')
  writeFileSync(path, 'pdf!')
  return path
}

const sendBubbles = (host: FakeHost): Bubble[] => host.calls.filter((call): call is Extract<HostCall, { type: 'sendRealtime' }> => call.type === 'sendRealtime').map(call => call.bubble)
const inputBegin = (host: FakeHost) => host.calls.find(call => call.type === 'inputBegin') as Extract<HostCall, { type: 'inputBegin' }>

test('/pending add with image + file: admitted together with the text, registered as QueuedMeta, delivered as one followup', async (t) => {
  const pdf = tempPdf(t)
  // 假 output 的 pendingList 静态返回：受理回复等同 /pending list（至少含本条）。
  const host = createHost({ state: { inTurn: true, pendingList: [{ no: 0, text: '看这个', images: [], files: [] }] } })
  await host.controller.handleInput([text('/pending add 看这个'), image('图.png'), { type: 'file', path: pdf, name: 'a.pdf' }])
  assert.deepEqual(host.calls.map(call => call.type).filter(type => type === 'saveImage' || type === 'saveFileStream'), ['saveImage', 'saveFileStream'])
  assert.deepEqual(inputBegin(host).options, {
    steer: false,
    queued: { text: '看这个', images: [{ type: 'image', path: '/host/echo.png' }], files: ['a.pdf'] },
  })
  const delivered = host.calls.filter(call => call.type === 'followup')
  assert.equal(delivered.length, 1)
  assert.deepEqual(delivered[0]!.message.content, [
    text('看这个'),
    { type: 'image', attachment: echo }, // 假 attachments 不回显 name
    { type: 'file', attachment: { attachmentId: 'sha256:file', name: 'a.pdf', bytes: 4 } },
  ])
  // 受理回复等同 /pending list（假 output 的 pendingList）。
  assert.deepEqual(sendBubbles(host), [[text('0. 看这个')]])
})

test('/pending add with a failed admission: the placeholder rides along and the [附件] notice is sent', async (t) => {
  const host = createHost({ state: { inTurn: true, saveImageThrows: true, pendingList: [{ no: 0, text: 'x', images: [], files: [] }] } })
  await host.controller.handleInput([text('/pending add x'), image()])
  assert.deepEqual(inputBegin(host).options!.queued!, { text: 'x', images: [], files: [] })
  assert.deepEqual(sendBubbles(host), [[text('[附件] 1 个附件未入库，已以文字占位交给模型。')], [text('0. x')]])
})

test('/pending add: only non-text parts become the queued media; a text part after the media is not the body', async () => {
  // 交错平台（飞书 post 等）会产生 [text, image, text]：正文只取命令里的文字，媒体之后的 text 不是正文。
  const host = createHost({ state: { inTurn: true, pendingList: [{ no: 0, text: 'x', images: [], files: [] }] } })
  await host.controller.handleInput([text('/pending add x'), image(), text('LEAKED')])
  assert.equal(inputBegin(host).options!.queued!.text, 'x')
  const delivered = host.calls.filter(call => call.type === 'followup')
  assert.deepEqual(delivered[0]!.message.content, [text('x'), { type: 'image', attachment: echo }])
})

test('/pending add: agent gone after admission → [INFO] 消息已丢弃, no registration, no list', async () => {
  const host = createHost({ state: { inTurn: true } })
  host.state.active = null
  await host.controller.handleInput([text('/pending add x'), image()])
  assert.deepEqual(host.types(), ['saveImage', 'sendRealtime'])
  assert.deepEqual(sendBubbles(host), [[text('[INFO] 消息已丢弃。')]])
})

test('/pending list renders each item as a text line followed by its images; files are listed by name', async () => {
  const host = createHost({
    state: {
      inTurn: true,
      pendingList: [
        { no: 0, text: '看这个', images: [{ type: 'image', path: '/host/a.png' }], files: ['a.pdf', 'b.pdf'] },
        { no: 1, text: '第二行在后面\n第二行', images: [], files: [] },
        { no: 3, text: '带两张图', images: [{ type: 'image', path: '/host/1.png' }, { type: 'image', path: '/host/2.png' }], files: [] },
      ],
    },
  })
  await host.controller.handleInput('/pending list')
  assert.deepEqual(sendBubbles(host), [[
    text('0. 看这个 📎 a.pdf,b.pdf'),
    { type: 'image', path: '/host/a.png' },
    text('1. 第二行在后面\n3. 带两张图'), // 两项都没有图片：相邻 text 合并
    { type: 'image', path: '/host/1.png' },
    { type: 'image', path: '/host/2.png' },
  ]])
})

test('/pending list in markdown: every text part is paragraph-lined on its own; images are untouched', async () => {
  const host = createHost({
    state: { inTurn: true, pendingList: [{ no: 0, text: '甲', images: [], files: [] }, { no: 1, text: '乙', images: [], files: [] }, { no: 2, text: '丙', images: [{ type: 'image', path: '/host/c.png' }], files: [] }, { no: 3, text: '丁', images: [], files: [] }] },
    prefs: { markdown: true },
  })
  await host.controller.handleInput('/pending list')
  assert.deepEqual(sendBubbles(host), [[
    text('0. 甲\n\n1. 乙\n\n2. 丙'),
    { type: 'image', path: '/host/c.png' },
    text('3. 丁'),
  ]])
})

test('/pending list: images the host cannot path (imageHostPath undefined or throwing) are skipped', async (t) => {
  for (const state of [{ imageHostPathResult: undefined }, { imageHostPathThrows: true }]) {
    const host = createHost({ state: { inTurn: true, ...state } })
    await host.controller.handleInput([text('/pending add x'), image(), { type: 'file', path: tempPdf(t), name: 'a.pdf' }])
    assert.deepEqual(inputBegin(host).options!.queued!, { text: 'x', images: [], files: ['a.pdf'] })
  }
})
