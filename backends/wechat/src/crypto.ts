// The AES-128-ECB + PKCS#7 that the WeChat CDN wraps every image and file in
// (research §9.2 / §9.3), as pure functions over `node:crypto`. Nothing here
// touches the network or the disk.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/** Ciphertext length of a `size`-byte plaintext: PKCS#7 always pads 1..16 bytes (research §9.3). */
export function aesEcbPaddedSize(size: number): number {
  return (Math.floor(size / 16) + 1) * 16
}

/** Encrypt a whole plaintext (the upload path: `getuploadurl` needs the length up front, research §9.3). */
export function aesEcbEncrypt(plain: Uint8Array, key: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

/** Decrypt a whole ciphertext. Throws when the length is not a multiple of 16 or the padding is wrong. */
export function decryptEcb(ciphertext: Uint8Array, key: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/**
 * Decrypt a download stream chunk by chunk without buffering it: ECB needs no
 * alignment between chunks (`update` holds back a partial block), and `final()`
 * strips the padding once the body ends. An error or abort in `body` propagates
 * as a rejection, so the consumer's `stage` sees a failed stream.
 */
export async function* decryptStream(body: AsyncIterable<Uint8Array>, key: Uint8Array): AsyncGenerator<Uint8Array> {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  for await (const chunk of body) {
    const plain = decipher.update(chunk)
    if (plain.length > 0) yield plain
  }
  const last = decipher.final() // empty when the plaintext is a whole number of blocks (PKCS#7 then pads a full block)
  if (last.length > 0) yield last
}

/** Hex MD5 of a whole plaintext: `getuploadurl`'s `rawfilemd5`. */
export function md5Hex(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex')
}

/** A fresh 128-bit AES key for one upload (every file gets its own, research §9.3). */
export function randomAesKey(): Buffer {
  return randomBytes(16)
}

/** A fresh `filekey`: 16 random bytes as 32 hex characters (research §9.3). */
export function randomFileKey(): string {
  return randomBytes(16).toString('hex')
}
