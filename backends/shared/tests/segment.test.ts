import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'

import { segmentText, utf8ByteLength } from '../src/segment.js'

type Measure = (s: string) => number

const codeUnits: Measure = (s) => s.length

/** Both documented measures run the same rule-based tests. */
const measures: [name: string, measure: Measure][] = [
  ['code units', codeUnits],
  ['UTF-8 bytes', utf8ByteLength],
]

/** Checks every rule of backends/README.md §5 that holds for any input. */
function assertLossless(text: string, max: number, measure: Measure): string[] {
  const chunks = segmentText(text, max, measure)
  assert.equal(chunks.join(''), text, 'join must reproduce the input')
  for (const [index, chunk] of chunks.entries()) {
    assert.ok(chunk.length > 0, `chunk ${index} is empty`)
    assert.ok(measure(chunk) <= max, `chunk ${index} measures ${measure(chunk)} > ${max}`)
    if (index === 0) continue
    const previous = chunks[index - 1]
    assert.ok(
      !(/[\uD800-\uDBFF]$/.test(previous) && /^[\uDC00-\uDFFF]/.test(chunk)),
      `boundary ${index} splits a surrogate pair`,
    )
    assert.ok(!(previous.endsWith('\r') && chunk.startsWith('\n')), `boundary ${index} splits a CRLF`)
  }
  return chunks
}

test('utf8ByteLength agrees with Buffer.byteLength', () => {
  const samples = ['', 'abc', '\u007f\u0080\u07ff\u0800', 'äöü', '中文', '😀', 'aä中😀', 'x'.repeat(1000)]
  for (const s of samples) {
    assert.equal(utf8ByteLength(s), Buffer.byteLength(s, 'utf8'), JSON.stringify(s))
  }
  for (const s of ['\ud800', '\udc00', '\ud800\ud800', '\ud800x', 'a\udc00b', '😀\udc00']) {
    assert.equal(utf8ByteLength(s), Buffer.byteLength(s, 'utf8'), 'unpaired surrogate')
  }
})

test('segmentText: empty input, short text, exact boundary and one over', () => {
  for (const [name, measure] of measures) {
    assert.deepEqual(segmentText('', 20, measure), [], name)
    assert.deepEqual(segmentText('hello', 20, measure), ['hello'], name)
    assert.deepEqual(segmentText('x'.repeat(20), 20, measure), ['x'.repeat(20)], name)
    assert.deepEqual(segmentText('x'.repeat(21), 20, measure), ['x'.repeat(20), 'x'], name)
  }
})

test('segmentText: an unbroken line is hard-cut at the budget and always advances', () => {
  for (const [name, measure] of measures) {
    const chunks = assertLossless('x'.repeat(101), 20, measure)
    assert.deepEqual(chunks.map((chunk) => chunk.length), [20, 20, 20, 20, 20, 1], name)
    assert.deepEqual(segmentText('abc', 1, measure), ['a', 'b', 'c'], name)
  }
  assert.deepEqual(
    segmentText('a'.repeat(9_000), 4_000).map((chunk) => chunk.length),
    [4_000, 4_000, 1_000],
  )
})

test('segmentText: a newline in the second half of the budget is preferred over a hard cut', () => {
  for (const [name, measure] of measures) {
    const preferred = 'a'.repeat(12) + '\n' + 'b'.repeat(30)
    assert.equal(assertLossless(preferred, 20, measure)[0], 'a'.repeat(12) + '\n', name)

    // A newline in the first half would leave a nearly empty chunk: ignore it.
    const ignored = 'a\n' + 'b'.repeat(45)
    assert.equal(assertLossless(ignored, 20, measure)[0], 'a\n' + 'b'.repeat(18), name)

    // A newline that ends exactly half of the budget is not in the second half.
    const half = `${'a'.repeat(9)}\n${'b'.repeat(30)}`
    assert.equal(assertLossless(half, 20, measure)[0], `${'a'.repeat(9)}\n${'b'.repeat(10)}`, name)
    const pastHalf = `${'a'.repeat(10)}\n${'b'.repeat(30)}`
    assert.equal(assertLossless(pastHalf, 20, measure)[0], `${'a'.repeat(10)}\n`, name)

    // Half of an odd budget is not a whole number: 2 units of 5 are not enough, 3 are.
    assert.equal(assertLossless(`a\n${'b'.repeat(10)}`, 5, measure)[0], 'a\nbbb', name)
    assert.equal(assertLossless(`aa\n${'b'.repeat(10)}`, 5, measure)[0], 'aa\n', name)
  }
})

test('segmentText: multi-line text is cut after newlines', () => {
  const line = `${'a'.repeat(3_900)}\n`
  const chunks = assertLossless(line.repeat(3), 4_000, codeUnits)
  assert.equal(chunks.length, 3)
  assert.ok(chunks.slice(0, -1).every((chunk) => chunk.endsWith('\n')))

  const bytes = assertLossless('aaaaa\nbbbbb\nccccc\n', 12, utf8ByteLength)
  assert.deepEqual(bytes, ['aaaaa\nbbbbb\n', 'ccccc\n'])
})

test('segmentText: the final line stays whole in the last chunk', () => {
  for (const [name, measure] of measures) {
    const chunks = assertLossless(`${'line content\n'.repeat(500)}[footer]`, 4_000, measure)
    assert.ok(chunks.at(-1)!.endsWith('[footer]'), name)
    assert.ok(chunks.slice(0, -1).every((chunk) => !chunk.includes('[footer]')), name)

    // The budget would run into the final line: cut before it instead.
    assert.deepEqual(segmentText(`${'x'.repeat(5)}\n${'f'.repeat(38)}`, 40, measure), [`${'x'.repeat(5)}\n`, 'f'.repeat(38)], name)
    // The final line does not fit together with the text before it: it gets the last chunk alone.
    assert.deepEqual(
      segmentText(`${'x'.repeat(49)}\n${'f'.repeat(15)}`, 20, measure),
      ['x'.repeat(20), 'x'.repeat(20), `${'x'.repeat(9)}\n`, 'f'.repeat(15)],
      name,
    )
  }
  // It does fit: it is appended to the preceding text, as in a short message.
  assert.deepEqual(
    segmentText(`${'x'.repeat(50)}\nfooter`, 20),
    ['x'.repeat(20), 'x'.repeat(20), `${'x'.repeat(10)}\nfooter`],
  )
})

test('segmentText: a final line longer than the budget is split like any other line', () => {
  for (const [name, measure] of measures) {
    const chunks = assertLossless(`ab\n${'c'.repeat(45)}`, 20, measure)
    assert.deepEqual(chunks, [`ab\n${'c'.repeat(17)}`, 'c'.repeat(20), 'c'.repeat(8)], name)
  }
})

test('segmentText: a trailing newline or CRLF needs no extra chunk', () => {
  for (const [name, measure] of measures) {
    assert.deepEqual(segmentText(`${'x'.repeat(19)}\n`, 20, measure), [`${'x'.repeat(19)}\n`], name)
    assert.deepEqual(segmentText(`${'x'.repeat(18)}\r\n`, 20, measure), [`${'x'.repeat(18)}\r\n`], name)
  }
})

test('segmentText: surrogate pairs are never split', () => {
  const chunks = assertLossless(`${'a'.repeat(3_999)}😀${'b'.repeat(100)}`, 4_000, codeUnits)
  assert.deepEqual(chunks, ['a'.repeat(3_999), `😀${'b'.repeat(100)}`])

  assert.deepEqual(segmentText(`${'a'.repeat(3)}😀`, 6, utf8ByteLength), ['aaa', '😀'])
})

test('segmentText: CRLF is never split', () => {
  const chunks = assertLossless(`${'a'.repeat(3_999)}\r\n${'b'.repeat(100)}`, 4_000, codeUnits)
  assert.deepEqual(chunks, ['a'.repeat(3_999), `\r\n${'b'.repeat(100)}`])

  for (const [name, measure] of measures) {
    assertLossless('line-one\r\nline-two\r\nline-three\r\n', 10, measure)
    assert.deepEqual(segmentText(`${'x'.repeat(5)}\r\n${'f'.repeat(38)}`, 40, measure), [`${'x'.repeat(5)}\r\n`, 'f'.repeat(38)], name)
  }
})

test('segmentText: multibyte text stays intact', () => {
  assert.deepEqual(
    segmentText('中文'.repeat(20), 12, codeUnits),
    ['中文'.repeat(6), '中文'.repeat(6), '中文'.repeat(6), '中文'.repeat(2)],
  )
  // 7 bytes hold one "中文" (6 bytes) or one "😀" (4 bytes), never two.
  assert.deepEqual(
    assertLossless('中文'.repeat(20), 7, utf8ByteLength),
    Array.from({ length: 20 }, () => '中文'),
  )
  assert.deepEqual(
    assertLossless(`${'中文'.repeat(20)}${'😀'.repeat(20)}`, 7, utf8ByteLength),
    [...Array.from({ length: 20 }, () => '中文'), ...Array.from({ length: 20 }, () => '😀')],
  )
  assert.equal(assertLossless('abc中文😀'.repeat(2_000), 18_000, utf8ByteLength).length, 2)
})

test('segmentText: whitespace is kept as is', () => {
  for (const [name, measure] of measures) {
    assert.deepEqual(segmentText('  leading and trailing  \n\n', 8, measure), ['  leadin', 'g and tr', 'ailing  ', '\n\n'], name)
  }
})

test('segmentText: default measure is UTF-16 code units', () => {
  assert.deepEqual(segmentText('😀😀', 2), ['😀', '😀'])
  assert.deepEqual(segmentText('😀😀', 4), ['😀😀'])
  assert.deepEqual(segmentText('😀😀', 4, utf8ByteLength), ['😀', '😀'])
  assert.deepEqual(segmentText('😀😀', 8, utf8ByteLength), ['😀😀'])
})

test('segmentText: any additive measure works', () => {
  const codePoints: Measure = (s) => [...s].length
  assert.deepEqual(segmentText('a😀b', 2, codePoints), ['a😀', 'b'])
})

test('segmentText: a non-additive measure is rejected instead of yielding oversized chunks', () => {
  // Each unit measures 1, so 20 of them seem to fit; the chunk as a whole measures 70.
  const jump: Measure = (s) => s.length + (s.length >= 10 ? 50 : 0)
  assert.throws(() => segmentText('x'.repeat(30), 20, jump), /measure is not additive/)
})

test('segmentText: random mixed text obeys every rule', () => {
  let seed = 42
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed / 2_147_483_648
  }
  const pieces = ['a', 'b', ' ', '\n', '\r\n', '😀', '中文', 'x'.repeat(50), '\ud800', '[footer]']
  for (const [name, measure] of measures) {
    for (let round = 0; round < 100; round += 1) {
      let text = ''
      while (text.length < 400) text += pieces[Math.floor(random() * pieces.length)]
      // 4 holds every atomic unit under both measures (a pair is 4 UTF-8 bytes).
      const max = 4 + Math.floor(random() * 37)
      const chunks = assertLossless(text, max, measure)
      const footer = text.slice(text.lastIndexOf('\n') + 1)
      if (footer !== '' && measure(footer) <= max) {
        assert.ok(chunks.at(-1)!.endsWith(footer), `${name}: final line split (max ${max})`)
      }
    }
  }
})

test('segmentText: invalid max is rejected', () => {
  for (const [name, measure] of measures) {
    for (const max of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => segmentText('abc', max, measure), /max must be a positive integer/, name)
    }
    assert.throws(() => segmentText('', 0, measure), /max must be a positive integer/, name)
  }
  assert.throws(() => segmentText('abc', '10' as unknown as number), TypeError)
})

test('segmentText: text must be a string', () => {
  for (const bad of [undefined, null, 42, ['ab'], new String('ab')]) {
    assert.throws(() => segmentText(bad as unknown as string, 20), /text must be a string/)
  }
})

test('segmentText: a budget too small for one atomic unit is rejected', () => {
  for (const [name, measure] of measures) {
    assert.throws(() => segmentText('a😀b', 1, measure), /max \(1\) is too small/, name)
    assert.throws(() => segmentText('a\r\nb', 1, measure), /max \(1\) is too small/, name)
  }
  assert.throws(() => segmentText('中', 2, utf8ByteLength), RangeError)
  assert.throws(() => segmentText(`x${'中'}`, 2, utf8ByteLength), RangeError)
})
