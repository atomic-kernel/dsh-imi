// 入站 admission（media.md §4.3）：把气泡（quote + 正文）里的图片 / 文件经 ctx.attachments 入库，
// 产出投递给宿主的 UserMessage.content。字节与归一化都由 DSH 持有，本模块只做逐部件映射：
//   text  → quote 的文字：正文为空时原样、否则每行加 `> `（正文原样）
//   image → 魔数嗅探 → saveImage，逐张 try/catch，失败只占位该张（一张坏图不拖累同消息的好图）
//   file  → createReadStream → saveFileStream（逐 chunk，不聚合），入库成功或失败后都 unlink 暂存文件
// 占位文案交给模型（[图片 #k: 未入库] / [文件 <name>: 未入库]），原因只记日志，调用方按 failed 另回提示。
// 最后合并相邻 text（'\n' 连接）：引用只有文字、正文也只有文字时是一个块。

import { createReadStream, rmSync } from 'node:fs'
import { basename } from 'node:path'
import type { Bubble, BubblePart } from '../backends.js'
import type { AttachmentService, Logger } from '../host.js'
import { blockquote, mergeTextParts } from '../output/format.js'
import type { QueuedMeta } from '../output/delivery.js'
import type { UserContent } from './delivery.js'

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

function matchesBytes(data: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (data.byteLength < offset + expected.length) return false
  return expected.every((byte, index) => data[offset + index] === byte)
}

function matchesAscii(data: Uint8Array, offset: number, value: string): boolean {
  if (data.byteLength < offset + value.length) return false
  for (let index = 0; index < value.length; index += 1) {
    if (data[offset + index] !== value.charCodeAt(index)) return false
  }
  return true
}

/** 字节魔数嗅探（与 DSH read-image.ts 同款）；认不出 → undefined。 */
export function sniffImageMediaType(data: Uint8Array): ImageMediaType | undefined {
  if (matchesBytes(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (matchesBytes(data, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')) return 'image/gif'
  if (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP')) return 'image/webp'
  return undefined
}

export interface Admitted {
  /** 投递给宿主的消息内容（quote 已按正文是否为空决定加不加 `> `、相邻 text 已合并）。 */
  content: UserContent
  /** 未入库的附件数（图片 + 文件）。 */
  failed: number
}

/** UserContent 的 text 块。 */
const text = (value: string): UserContent[number] => ({ type: 'text', text: value })

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把气泡作为普通消息入库（media.md §4.3）。quote 在前、bubble 在后，输出顺序 = 输入顺序。
 * 不抛：单个附件失败只占位该附件；暂存文件删不掉只记日志（残留随 shutdown 的 cleanup 消失）。
 */
export async function admitBubble(attachments: AttachmentService, quote: Bubble, bubble: Bubble, logger: Logger): Promise<Admitted> {
  const raw: UserContent = []
  let failed = 0
  let imageNo = 0
  const fail = (placeholder: string, reason: unknown): void => {
    failed += 1
    raw.push(text(placeholder))
    logger.warn('[dsh-imi:input] attachment not admitted: %s', reasonOf(reason))
  }

  // 正文为空（只 @bot + 引用）时引用就是用户要说的话，不加 `> `；有正文时引用每行加 `> `。
  const quoted = bubble.length === 0 ? (line: string) => line : blockquote
  for (const [index, part] of [...quote, ...bubble].entries()) {
    if (part.type === 'text') {
      // 引用文字按 quoted 处理；backend 的旧 quote 可能带尾换行，先 trimEnd（两种形态都去）。
      raw.push(text(index < quote.length ? quoted(part.text.trimEnd()) : part.text))
    } else if ('data' in part) {
      imageNo += 1
      const mediaType = sniffImageMediaType(part.data) ?? part.mediaType
      if (mediaType === undefined) {
        fail(`[图片 #${imageNo}: 未入库]`, new Error('unknown image type'))
        continue
      }
      try {
        const attachment = await attachments.saveImage({ data: part.data, mediaType, ...(part.name === undefined ? {} : { name: part.name }) })
        raw.push({ type: 'image', attachment })
      } catch (error) {
        fail(`[图片 #${imageNo}: 未入库]`, error)
      }
    } else if (part.type === 'file') {
      const name = part.name ?? basename(part.path)
      try {
        const attachment = await attachments.saveFileStream({ data: createReadStream(part.path), ...(part.name === undefined ? {} : { name: part.name }) })
        raw.push({ type: 'file', attachment })
      } catch (error) {
        fail(`[文件 ${name}: 未入库]`, error)
      } finally {
        try {
          rmSync(part.path, { force: true })
        } catch (error) {
          logger.warn('[dsh-imi:input] staged file not removed: %s', reasonOf(error))
        }
      }
    }
    // 出站形态的 image.path 不会出现在入站气泡里；出现也不入库（backend 合同保证）。
  }

  return { content: mergeTextParts(raw, '\n'), failed }
}

/**
 * 排队消息的摘要（/pending list 用，media.md §4.5）：图片引用在这里经 imageHostPath 解析成宿主路径
 * （返回 undefined 或抛错则跳过该图），文件只记 name。只有 /pending 路径调用。
 */
export function queuedMeta(attachments: AttachmentService, text: string, content: UserContent): QueuedMeta {
  const images: Array<{ type: 'image'; path: string }> = []
  const files: string[] = []
  for (const block of content) {
    if (block.type === 'image') {
      try {
        const path = attachments.imageHostPath(block.attachment)
        if (path !== undefined) images.push({ type: 'image', path })
      } catch {
        // 跳过该图
      }
    } else if (block.type === 'file') {
      files.push(block.attachment.name)
    }
  }
  return { text, images, files }
}
