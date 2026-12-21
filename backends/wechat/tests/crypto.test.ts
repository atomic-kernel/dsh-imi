import assert from 'node:assert/strict'
import test from 'node:test'

import { aesEcbEncrypt, aesEcbPaddedSize, decryptEcb, decryptStream, md5Hex, randomAesKey, randomFileKey } from '../src/crypto.js'

const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex')

async function collect(stream: AsyncIterable<Uint8Array>): Promise<{ chunks: Uint8Array[]; bytes: Buffer }> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { chunks, bytes: Buffer.concat(chunks) }
}

test('crypto: the padded size is the next 16-byte boundary above the plaintext (PKCS#7 always pads)', () => {
  assert.equal(aesEcbPaddedSize(0), 16)
  assert.equal(aesEcbPaddedSize(15), 16)
  assert.equal(aesEcbPaddedSize(16), 32)
  assert.equal(aesEcbPaddedSize(17), 32)
  assert.equal(aesEcbPaddedSize(100 * 1024 * 1024), 100 * 1024 * 1024 + 16)
})

test('crypto: encrypt then decrypt round-trips plaintexts of every length mod 16', () => {
  for (let length = 0; length <= 48; length += 1) {
    const plain = Buffer.from(Array.from({ length }, (_, i) => (i * 7 + 3) & 0xff))
    const cipher = aesEcbEncrypt(plain, KEY)
    assert.equal(cipher.length, aesEcbPaddedSize(length))
    assert.deepEqual(decryptEcb(cipher, KEY), plain)
  }
  assert.deepEqual(decryptEcb(aesEcbEncrypt(new Uint8Array(0), KEY), KEY), Buffer.alloc(0))
})

test('crypto: decryptEcb throws on a length that is not a multiple of 16 and on a wrong key', () => {
  const cipher = aesEcbEncrypt(Buffer.from('hello world'), KEY)
  assert.throws(() => decryptEcb(cipher.subarray(0, cipher.length - 1), KEY))
  assert.throws(() => decryptEcb(cipher, Buffer.alloc(16)))
})

test('crypto: decryptStream yields plaintext per chunk and strips the padding at the end', async () => {
  const plain = Buffer.alloc(100, 7)
  const cipher = aesEcbEncrypt(plain, KEY) // 112 bytes
  // Chunk boundaries that are not multiples of 16, then 16-aligned ones: either way the
  // plaintext comes out as the download proceeds (OpenSSL holds back the last block until
  // `final()` so it can strip the padding), never as one buffer at the end.
  for (const sizes of [[5, 65, 42], [48, 48, 16], [112], [1, 1, 110]]) {
    const pieces: Uint8Array[] = []
    let offset = 0
    for (const size of sizes) {
      pieces.push(cipher.subarray(offset, offset + size))
      offset += size
    }
    async function* body(): AsyncGenerator<Uint8Array> {
      yield* pieces
    }
    const { chunks, bytes } = await collect(decryptStream(body(), KEY))
    assert.deepEqual(bytes, plain, `sizes ${sizes.join('+')}`)
    assert.ok(chunks.length >= 2 && chunks.length <= sizes.length + 1, `sizes ${sizes.join('+')}: ${chunks.length} chunks`)
    for (const chunk of chunks) assert.ok(chunk.length > 0, 'no empty chunk is emitted')
  }
})

test('crypto: decryptStream rejects on a bad padding or a failing body, so a consuming stage fails too', async () => {
  const junk = Buffer.alloc(32, 0xab)
  async function* garbage(): AsyncGenerator<Uint8Array> {
    yield junk.subarray(0, 16)
    yield junk.subarray(16)
  }
  await assert.rejects(collect(decryptStream(garbage(), KEY)))
  const boom = new Error('connection reset')
  async function* failing(): AsyncGenerator<Uint8Array> {
    yield aesEcbEncrypt(Buffer.alloc(16, 1), KEY).subarray(0, 8)
    throw boom
  }
  await assert.rejects(collect(decryptStream(failing(), KEY)), boom)
})

test('crypto: md5Hex, randomAesKey and randomFileKey have the shapes getuploadurl expects', () => {
  assert.equal(md5Hex(Buffer.from('hello')), '5d41402abc4b2a76b9719d911017c592')
  assert.equal(md5Hex(new Uint8Array(0)), 'd41d8cd98f00b204e9800998ecf8427e')
  const key = randomAesKey()
  assert.ok(key.length === 16)
  assert.match(randomFileKey(), /^[0-9a-f]{32}$/)
  assert.notDeepEqual(randomAesKey(), key, 'a fresh key per call')
})
