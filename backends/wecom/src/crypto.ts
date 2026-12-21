// The AES-256-CBC that WeCom wraps every inbound image and file in (research
// §9.1 / §9.2), as pure functions over `node:crypto`: the key is the Base64
// `aeskey` of the callback (32 bytes), the IV its first 16 bytes, the padding
// PKCS#7 to a multiple of 32 bytes. Nothing here touches the network or disk.

import { createCipheriv, createDecipheriv } from 'node:crypto'

/** WeCom pads its payloads to a multiple of 32 bytes, not of the AES block size. */
const PAD = 32

function decipherFor(key: Uint8Array): ReturnType<typeof createDecipheriv> {
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  decipher.setAutoPadding(false) // Node's automatic unpadding only knows 16-byte blocks
  return decipher
}

/** Strip the PKCS#7 padding of a whole decrypted plaintext; throws when it is not valid. */
function unpad(buf: Uint8Array): Uint8Array {
  const padLen = buf[buf.length - 1] // undefined for an empty buffer: also invalid
  if (!(padLen >= 1 && padLen <= PAD) || padLen > buf.length) throw new Error(`Invalid PKCS#7 padding value: ${padLen}`)
  for (let i = buf.length - padLen; i < buf.length; i += 1) {
    if (buf[i] !== padLen) throw new Error('Invalid PKCS#7 padding: padding bytes mismatch')
  }
  return buf.subarray(0, buf.length - padLen)
}

/** The `aeskey` of a callback, Base64-decoded, when it is exactly 32 bytes; otherwise null. */
export function parseAesKey(base64: string | null): Uint8Array | null {
  if (typeof base64 !== 'string' || base64 === '') return null
  const key = Buffer.from(base64, 'base64')
  return key.length === 32 ? key : null
}

/** Decrypt a whole ciphertext (inbound images are read whole). Throws when the length is not a multiple of 16 or the padding is wrong. */
export function decryptCbc(ciphertext: Uint8Array, key: Uint8Array): Uint8Array {
  const decipher = decipherFor(key)
  return unpad(Buffer.concat([decipher.update(ciphertext), decipher.final()]))
}

/**
 * Decrypt a download stream chunk by chunk without buffering it: `update`
 * holds back a partial block, and the last 32 bytes are held back as well
 * because the final block may be all padding (nothing empty is ever yielded).
 * An error or abort in `body` propagates as a rejection, so the core's
 * `stage` sees a failed stream.
 */
export async function* decryptStreamCbc(body: AsyncIterable<Uint8Array>, key: Uint8Array): AsyncGenerator<Uint8Array> {
  const decipher = decipherFor(key)
  let held: Uint8Array = Buffer.alloc(0)
  for await (const chunk of body) {
    const out = Buffer.concat([held, decipher.update(chunk)])
    const cut = Math.max(0, out.length - PAD)
    held = out.subarray(cut)
    if (cut > 0) yield out.subarray(0, cut)
  }
  const last = unpad(Buffer.concat([held, decipher.final()]))
  if (last.length > 0) yield last
}

/** Encrypt a whole plaintext with WeCom's 32-byte PKCS#7; only tests use it, to build ciphertexts. */
export function encryptCbc(plain: Uint8Array, key: Uint8Array): Buffer {
  const padLen = PAD - (plain.length % PAD)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(plain), cipher.update(Buffer.alloc(padLen, padLen)), cipher.final()])
}
