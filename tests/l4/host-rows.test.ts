// The host row old preset declarations need (docs/impl/subagent-model-selection-settings.md):
// dsh-imi mounts `@deepseek-ai/dsh-tool-subagent/model-selection-settings` only when the
// loaded declarations ask for subagentModelSelection and the profile has no official row.
// The two DSH lines differ by design (≤ 0.2.1 declarations carry `modelSelectionSettings:
// true`, 0.4.0 declarations do not), so the default-profile cases are gated on the DSH
// version. Only measured versions are listed; another version skips them with a reason.
// The version is the one thing this file reads outside ./lib/index.ts: the booted
// install's own package.json, through the harness's install resolver.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveDshInstall } from './boot.js'
import { DISCARD_TEXT, FOOTER_RE, includes, isIdleMarker, startHarness, text, type Harness } from './lib/index.js'

const MODULE = '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
const OFFICIAL_ID = 'subagent-model-selection-settings'
const DSH_IMI_ID = 'dsh-imi-subagent-model-selection-settings'

/** Measured DSH versions → whether their preset declarations need subagentModelSelection. */
const DECLARATIONS_NEED_SERVICE: Readonly<Record<string, boolean>> = Object.freeze({
  '0.2.0-rc.1': true,
  '0.2.1-rc.5': true,
  '0.4.0-alpha.1': false,
})

function dshVersion(): string {
  const manifest = JSON.parse(readFileSync(join(resolveDshInstall(), 'package.json'), 'utf8')) as { version?: string }
  return manifest.version ?? ''
}

const VERSION = dshVersion()
const MEASURED = Object.hasOwn(DECLARATIONS_NEED_SERVICE, VERSION)
const NEEDS_SERVICE = DECLARATIONS_NEED_SERVICE[VERSION] === true
const SKIP_UNMEASURED = `DSH ${VERSION || '(unknown)'} is not a measured version; add it to DECLARATIONS_NEED_SERVICE`

const modelSelectionRows = (rows: ReturnType<Harness['rows']>) => rows.filter(row => row.name === MODULE)

/** One ordinary turn: the scripted reply arrives as a bubble; nothing was discarded. */
async function chatOnce(h: Harness, reply: string): Promise<void> {
  h.model.chat(text(reply))
  await h.say('hello')
  const bubble = await h.bubbles.waitFor(includes(reply))
  assert.match(bubble, FOOTER_RE)
  assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  assert.equal(h.bubbles.texts.some(text => text.includes(DISCARD_TEXT)), false, 'a message was discarded')
}

test('default profile, old-line DSH: dsh-imi mounts the row the declarations need, and chat works', { timeout: 45_000, skip: MEASURED ? (NEEDS_SERVICE ? false : 'declarations of this DSH do not need the service') : SKIP_UNMEASURED }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0 })
  try {
    const rows = modelSelectionRows(h.rows())
    assert.deepEqual(rows.map(row => [row.id, row.disabled]), [[DSH_IMI_ID, false]])
    await chatOnce(h, 'old-line-row-ok')
  } finally {
    await h.close()
  }
})

test('default profile, new DSH: no model-selection row is mounted at all, and chat works', { timeout: 45_000, skip: MEASURED ? (NEEDS_SERVICE ? 'declarations of this DSH need the service' : false) : SKIP_UNMEASURED }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0 })
  try {
    // The direct check of the review decision: nothing is left behind when nothing needs it.
    assert.deepEqual(modelSelectionRows(h.rows()), [])
    assert.equal(h.rows().some(row => row.id === DSH_IMI_ID), false)
    await chatOnce(h, 'new-dsh-no-row-ok')
  } finally {
    await h.close()
  }
})

test('with the official row declared by the profile: it stays the only one, and chat works', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, officialModelSelectionRow: true })
  try {
    const rows = modelSelectionRows(h.rows())
    assert.deepEqual(rows.map(row => [row.id, row.disabled]), [[OFFICIAL_ID, false]])
    assert.equal(h.rows().some(row => row.id === DSH_IMI_ID), false)
    await chatOnce(h, 'official-row-ok')
  } finally {
    await h.close()
  }
})
