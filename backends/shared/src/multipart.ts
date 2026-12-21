// Hand-built multipart/form-data for platform uploads (telegram design §11.6,
// dingtalk design §13.6; lifted from backends/telegram/src/multipart.ts).
//
// Pure module: no file system, no network. The bytes come from `file.open()`,
// which is called on the first pull so a request that is never sent never
// opens the file; the explicit length lets the caller send a Content-Length
// header instead of chunked encoding.

import { randomBytes } from 'node:crypto'

/** The file part of an upload; `size` comes from stat so the length is known before anything is read. */
export interface UploadFile {
  name: string
  contentType: string
  size: number
  open(): AsyncIterable<Uint8Array>
}

export interface MultipartBody {
  body: ReadableStream<Uint8Array>
  contentType: string
  /** Exact byte length of the body: head parts + file.size + trailer. */
  length: number
}

/** undici and browsers write the filename as UTF-8, escaping only `"` and line breaks. */
function escapeName(name: string): string {
  return name.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

/**
 * Build a multipart body with the given text fields followed by one file part.
 */
export function multipartBody(
  fields: ReadonlyArray<readonly [string, string]>,
  file: { field: string } & UploadFile,
): MultipartBody {
  const boundary = `----dshimi${randomBytes(12).toString('hex')}`
  const encode = (text: string) => new TextEncoder().encode(text)
  const head = encode(
    fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')
      + `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${escapeName(file.name)}"\r\n`
      + `Content-Type: ${file.contentType}\r\n\r\n`,
  )
  const tail = encode(`\r\n--${boundary}--\r\n`)

  let iterator: AsyncIterator<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (iterator === undefined) {
        controller.enqueue(head)
        iterator = file.open()[Symbol.asyncIterator]()
        return
      }
      const next = await iterator.next()
      if (next.done) {
        controller.enqueue(tail)
        controller.close()
        return
      }
      controller.enqueue(next.value)
    },
    // ReadableStream contract cleanup: return() destroys the fs Readable. undici does not
    // call cancel() on a mid-body abort (it drains the body instead and the fd is released
    // at EOF / write error), so this is a courtesy close, not the fd-release path.
    async cancel() {
      await iterator?.return?.()
    },
  })

  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    length: head.byteLength + file.size + tail.byteLength,
  }
}
