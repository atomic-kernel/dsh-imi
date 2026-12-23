// 入站 admission（media.md §4.3）：魔数嗅探、逐张占位、文件流式入库与 unlink、quote 合并、排队摘要。
// 直接调 admitBubble / queuedMeta / sniffImageMediaType；假 attachments 记录调用。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { admitBubble, queuedMeta, sniffImageMediaType } from '../dist/src/input/media.js'
import type { AttachmentService, ImageAttachmentRef, Logger } from '../src/host.js'
import type { BubblePart } from '../src/backends.js'
import type { UserContent } from '../src/input/delivery.js'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0])
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0])
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 1, 1, 1, 0x57, 0x45, 0x42, 0x50, 0])
const BOGUS = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

const image = (data: Uint8Array, extra: Partial<{ mediaType: string; name: string }> = {}): BubblePart =>
  ({ type: 'image', data, ...extra })
const file = (path: string, name?: string): BubblePart => ({ type: 'file', path, ...(name === undefined ? {} : { name }) })
const text = (value: string) => ({ type: 'text' as const, text: value })

interface FakeAttachments extends AttachmentService {
  calls: string[]
  warnings: string[]
  set: { saveImageThrows?: boolean; saveFileStreamThrows?: boolean; imageHostPath?: string | ((ref: ImageAttachmentRef) => string | undefined) }
}

function fakeAttachments(): FakeAttachments {
  const calls: string[] = []
  const warnings: string[] = []
  const fake: FakeAttachments = {
    calls,
    warnings,
    set: { imageHostPath: '/host/echo.png' },
    async saveImage(input) {
      calls.push(`image:${input.mediaType}:${input.name ?? '-'}`)
      if (fake.set.saveImageThrows) throw new Error('saveImage boom')
      return { attachmentId: `sha256:${input.mediaType}`, mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1, ...(input.name === undefined ? {} : { name: input.name }) }
    },
    async saveFileStream(input) {
      let bytes = 0
      for await (const chunk of input.data) bytes += chunk.byteLength
      calls.push(`file:${input.name ?? '-'}:${bytes}`)
      if (fake.set.saveFileStreamThrows) throw new Error('saveFileStream boom')
      return { attachmentId: 'sha256:file', name: input.name ?? 'file', bytes }
    },
    imageHostPath(ref) {
      const value = fake.set.imageHostPath
      return typeof value === 'function' ? value(ref) : value
    },
  }
  return fake
}

function harness() {
  const attachments = fakeAttachments()
  const localLogger: Logger = { warn: (message, ...args) => { attachments.warnings.push(String(message).replace(/%s/u, String(args[0]))) }, info: () => {} }
  return { attachments, logger: localLogger }
}

function tempFile(t: { after(fn: () => unknown): unknown }, bytes = 'hello'): string {
  const dir = mkdtempSync(join(tmpdir(), 'imi-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'a.txt')
  writeFileSync(path, bytes)
  return path
}

// ---------------------------------------------------------------- 魔数嗅探

test('sniffImageMediaType: PNG / JPEG / GIF87a|GIF89a / RIFF-WEBP by signature; anything else undefined', () => {
  assert.equal(sniffImageMediaType(PNG), 'image/png')
  assert.equal(sniffImageMediaType(JPEG), 'image/jpeg')
  assert.equal(sniffImageMediaType(GIF), 'image/gif')
  assert.equal(sniffImageMediaType(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0])), 'image/gif')
  assert.equal(sniffImageMediaType(WEBP), 'image/webp')
  assert.equal(sniffImageMediaType(BOGUS), undefined)
  assert.equal(sniffImageMediaType(Uint8Array.of(0x89)), undefined)
})

// ---------------------------------------------------------------- 图片

test('admitBubble: image bytes are sniffed; a wrong declared mediaType is overridden, an unknown sniff falls back to it', async () => {
  const { attachments, logger } = harness()
  const { content, failed } = await admitBubble(attachments, [], [image(PNG, { mediaType: 'image/jpeg' }), image(BOGUS, { mediaType: 'image/webp', name: 'x' })], logger)
  assert.equal(failed, 0)
  assert.deepEqual(attachments.calls, ['image:image/png:-', 'image:image/webp:x'])
  assert.deepEqual(content, [
    { type: 'image', attachment: { attachmentId: 'sha256:image/png', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } },
    { type: 'image', attachment: { attachmentId: 'sha256:image/webp', mediaType: 'image/webp', bytes: 12, width: 1, height: 1, name: 'x' } },
  ])
})

test('admitBubble: an image that is neither sniffable nor declared becomes a placeholder; only that image fails', async () => {
  const { attachments, logger } = harness()
  const { content, failed } = await admitBubble(attachments, [], [image(PNG), image(BOGUS), text('看')], logger)
  assert.equal(failed, 1)
  assert.deepEqual(content, [
    { type: 'image', attachment: { attachmentId: 'sha256:image/png', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } },
    text('[图片 #2: 未入库]\n看'),
  ])
  assert.deepEqual(attachments.calls, ['image:image/png:-'])
  assert.match(attachments.warnings.join('\n'), /attachment not admitted: unknown image type/u)
})

test('admitBubble: saveImage failures are isolated per image and numbered across quote + bubble (1-based)', async () => {
  const { attachments, logger } = harness()
  attachments.set.saveImageThrows = true
  const { content, failed } = await admitBubble(attachments, [text('引用'), image(GIF)], [image(JPEG), text('正文')], logger)
  assert.equal(failed, 2)
  assert.deepEqual(content, [text('> 引用\n[图片 #1: 未入库]\n[图片 #2: 未入库]\n正文')]) // 两张都失败：占位与前后文字合并成一块
  assert.equal(attachments.warnings.length, 2)
  assert.match(attachments.warnings[0]!, /saveImage boom/u)
})

// ---------------------------------------------------------------- 文件

test('admitBubble: a staged file is streamed into the store (not read whole) and unlinked afterwards', async (t) => {
  const { attachments, logger } = harness()
  const path = tempFile(t, 'hello world')
  const { content, failed } = await admitBubble(attachments, [], [file(path, 'report.pdf'), text('见附件')], logger)
  assert.equal(failed, 0)
  assert.deepEqual(attachments.calls, ['file:report.pdf:11'])
  assert.deepEqual(content, [{ type: 'file', attachment: { attachmentId: 'sha256:file', name: 'report.pdf', bytes: 11 } }, text('见附件')])
  assert.equal(await exists(path), false)
})

test('admitBubble: a file that fails admission becomes a placeholder named basename(path) and is still unlinked', async (t) => {
  const { attachments, logger } = harness()
  attachments.set.saveFileStreamThrows = true
  const path = tempFile(t, 'x')
  const { content, failed } = await admitBubble(attachments, [file(path)], [text('正文')], logger)
  assert.equal(failed, 1)
  assert.deepEqual(content, [text(`[文件 a.txt: 未入库]\n正文`)])
  assert.equal(await exists(path), false)
  assert.match(attachments.warnings.join('\n'), /saveFileStream boom/u)
})

test('admitBubble: a placeholder merges with the text before it; a missing staged file is just a failed file', async () => {
  const { attachments, logger } = harness()
  const { content, failed } = await admitBubble(attachments, [], [text('看'), file('/nonexistent/dir/a.pdf', 'a.pdf')], logger)
  assert.equal(failed, 1)
  assert.deepEqual(content, [text('看\n[文件 a.pdf: 未入库]')])
})

// ---------------------------------------------------------------- quote 合并

test('admitBubble: quote text gets "> " per line (trailing newline trimmed) and merges with body text when no media separates them', async () => {
  const { attachments, logger } = harness()
  const textOnly: UserContent = (await admitBubble(attachments, [text('引用\n第二行\n')], [text('正文')], logger)).content
  assert.deepEqual(textOnly, [text('> 引用\n> 第二行\n正文')])
  const withImage = await admitBubble(attachments, [text('引用'), image(PNG)], [text('正文')], logger)
  assert.deepEqual(withImage.content, [text('> 引用'), { type: 'image', attachment: { attachmentId: 'sha256:image/png', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } }, text('正文')])
  const blank = await admitBubble(attachments, [text('a\n\nb')], [image(PNG)], logger)
  assert.deepEqual(blank.content[0], text('> a\n>\n> b'))
})

test('admitBubble: an empty body delivers the quote as the user message itself — no "> ", trailing newline trimmed, media kept in order', async () => {
  const { attachments, logger } = harness()
  const textOnly = await admitBubble(attachments, [text('引用\n第二行\n')], [], logger)
  assert.deepEqual(textOnly.content, [text('引用\n第二行')])
  const withImage = await admitBubble(attachments, [text('引用'), image(PNG)], [], logger)
  assert.deepEqual(withImage.content, [text('引用'), { type: 'image', attachment: { attachmentId: 'sha256:image/png', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } }])
})

// ---------------------------------------------------------------- 排队摘要

test('queuedMeta: resolves image refs through imageHostPath (undefined / throw → skipped) and lists file names', async (t) => {
  const { attachments, logger } = harness()
  const path = tempFile(t, 'abc')
  const other = tempFile(t, 'de')
  const { content } = await admitBubble(attachments, [], [image(PNG), file(path, 'a.pdf'), file(other, 'b.pdf')], logger)
  assert.deepEqual(queuedMeta(attachments, '看这些', content), { text: '看这些', images: [{ type: 'image', path: '/host/echo.png' }], files: ['a.pdf', 'b.pdf'] })
  attachments.set.imageHostPath = undefined
  assert.deepEqual(queuedMeta(attachments, 'x', content).images, [])
  attachments.set.imageHostPath = () => { throw new Error('no host path') }
  assert.deepEqual(queuedMeta(attachments, 'x', content).images, [])
})

async function exists(path: string): Promise<boolean> {
  const { access } = await import('node:fs/promises')
  return access(path).then(() => true, () => false)
}
