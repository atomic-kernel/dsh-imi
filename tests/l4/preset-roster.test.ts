// Presets on the real host: `/preset` renders the roster DSH actually
// registered (nothing unavailable), and a profile preset-patch row reaches the
// model. L4 boots the same real DSH in-process, so both are asserted here at
// the black-box boundary (IM bubbles + what the model received).

import test from 'node:test'
import assert from 'node:assert/strict'

import { PRESET_IDS } from '../../dist/src/presets/meta.js'
import { FOOTER_RE, includes, startHarness, text } from './lib/index.js'

test('/preset lists the real host roster: the current preset is marked and nothing is unavailable', { timeout: 45_000 }, async () => {
  const h = await startHarness()
  try {
    await h.input('/preset')
    const reply = await h.bubbles.waitFor(includes('可用 presets：'))

    const lines = reply.split('\n').filter(line => line !== '')
    assert.deepEqual(lines.slice(0, 2), ['preset: standard', '可用 presets：'])
    const roster = lines.slice(2)
    for (const id of PRESET_IDS) {
      // The exact line of an available preset: a broken one would carry `（不可用）`.
      const expected = `${id === 'standard' ? '* ' : '  '}${id}`
      assert.equal(roster.includes(expected), true, `roster line missing: ${expected}`)
    }
    // The roster is whatever the host registered; nothing in it may be unavailable.
    assert.doesNotMatch(reply, /（不可用）/)

    // A command reply: no footer, and nothing reaches the model.
    assert.doesNotMatch(reply, FOOTER_RE)
    assert.equal(h.model.requests.length, 0)
  } finally {
    await h.close()
  }
})

test('a profile preset-patch row reaches the model: the persona prefix is in the system message', { timeout: 45_000 }, async () => {
  const persona = 'PRESET-PATCH-OK. You are a coding agent.'
  const h = await startHarness({ personaPrefix: persona })
  try {
    h.model.chat(text('patch-check-done'))
    await h.say('hello')
    await h.bubbles.waitFor(includes('patch-check-done'))

    // DSH carries the system prompt as the first message, as text blocks.
    const system = h.model.chatAt(0).messages[0]
    assert.equal(system?.role, 'system')
    const texts = (system?.content ?? [])
      .filter(block => block?.type === 'text')
      .map(block => block.text)
    assert.equal(texts.some(text => text?.includes(persona)), true, 'persona prefix missing from the system message')
  } finally {
    await h.close()
  }
})
