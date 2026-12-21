import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { decryptCbc, decryptStreamCbc, encryptCbc, parseAesKey } from '../src/crypto.js'

const KEY = Buffer.alloc(32, 7)
const KEY_B64 = KEY.toString('base64')

function split(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size))
  return out
}

function fromChunks(chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const chunk of chunks) yield chunk
  })()
}

/** Concatenate a decrypted stream, failing on the first empty chunk. */
async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    assert.ok(chunk.length > 0, 'an empty chunk was yielded')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

test('crypto: parseAesKey accepts exactly 32 bytes of Base64 and nothing else', () => {
  assert.deepEqual(Buffer.from(parseAesKey(KEY_B64) as Uint8Array), KEY)
  assert.equal(parseAesKey(null), null)
  assert.equal(parseAesKey(''), null)
  assert.equal(parseAesKey(undefined as unknown as string), null)
  assert.equal(parseAesKey(Buffer.alloc(31).toString('base64')), null)
  assert.equal(parseAesKey('k'), null)
})

test('crypto: decryptCbc undoes encryptCbc for every size from 0 to 64 bytes', () => {
  for (let size = 0; size <= 64; size += 1) {
    const plain = randomBytes(size)
    assert.deepEqual(Buffer.from(decryptCbc(encryptCbc(plain, KEY), KEY)), plain, `size ${size}`)
  }
  assert.equal(encryptCbc(Buffer.alloc(5), KEY).length, 32) // padded to a multiple of 32
})

test('crypto: decryptCbc throws on a wrong key, a bad length and tampered padding', () => {
  const ciphertext = encryptCbc(Buffer.from('hello wecom payload!'), KEY)
  assert.throws(() => decryptCbc(ciphertext, Buffer.alloc(32, 9)), /Invalid PKCS#7 padding value/)
  assert.throws(() => decryptCbc(ciphertext.subarray(0, 15), KEY), /wrong final block length/i)
  assert.throws(() => decryptCbc(new Uint8Array(0), KEY), /Invalid PKCS#7 padding value/)
  const tampered = Buffer.from(ciphertext)
  tampered[tampered.length - 17] ^= 0xff // CBC: this flips the last padding byte into an invalid value
  assert.throws(() => decryptCbc(tampered, KEY), /Invalid PKCS#7 padding value/)
})

test('crypto: decryptStreamCbc round-trips whatever the chunk boundaries and never yields an empty chunk', async () => {
  for (const size of [0, 1, 15, 16, 17, 31, 32, 33, 64, 1000, 100_000]) {
    const plain = randomBytes(size)
    const ciphertext = encryptCbc(plain, KEY)
    for (const chunkSize of [1, 7, 16, 512 * 1024]) {
      const out = await collect(decryptStreamCbc(fromChunks(split(ciphertext, chunkSize)), KEY))
      assert.deepEqual(out, plain, `size ${size}, chunks of ${chunkSize}`)
    }
  }
})

test('crypto: decryptStreamCbc rejects on bad padding, an empty body and a body that fails mid-way', async () => {
  const tampered = encryptCbc(Buffer.from('x'), KEY)
  tampered[tampered.length - 17] ^= 0xff
  await assert.rejects(collect(decryptStreamCbc(fromChunks([tampered]), KEY)), /Invalid PKCS#7 padding value/)
  await assert.rejects(collect(decryptStreamCbc(fromChunks([]), KEY)), /Invalid PKCS#7 padding value/)
  const failing = (async function* () {
    yield encryptCbc(Buffer.from('hello'), KEY).subarray(0, 16)
    throw new Error('connection reset')
  })()
  await assert.rejects(collect(decryptStreamCbc(failing, KEY)), /connection reset/)
})

test('crypto: decryptStreamCbc rejects a truncated (non-block-multiple) ciphertext stream', async () => {
  const truncated = encryptCbc(Buffer.from('hello'), KEY).subarray(0, 17)
  await assert.rejects(collect(decryptStreamCbc(fromChunks([truncated.subarray(0, 7), truncated.subarray(7)]), KEY)), /wrong final block length/)
})
