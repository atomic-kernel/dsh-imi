// L3 acceptance: real dsh + fake-tui + fake-gateway. Default: skipped; no real
// dsh process is started. Opt in with DSH_IMI_REAL_CHAIN=1.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  realChainSkipReason,
  runRealChainSmoke,
} from '../helpers/acceptance-real-chain.mjs'

const skip = realChainSkipReason()

test('real dsh + fake-tui + fake-gateway smoke (opt-in)', {
  skip,
  timeout: 120_000,
}, async () => {
  const result = await runRealChainSmoke()
  assert.equal(result.ok, true)
  assert.match(result.presetReply, /preset: standard/u)
  assert.match(result.presetReply, /可用 presets：/u)
  assert.match(result.presetReply, /\* standard/u)
  assert.match(result.presetReply, /  minimal/u)
  assert.doesNotMatch(result.presetReply, /（不可用）/u)
  assert.match(result.helpReply, /可用命令：/u)
  assert.match(result.footerLine, /^ctx .+ · (running|idle) · .+ tps · ttft .+$/u)
  assert.ok(['idle-footer', 'idle-marker'].includes(result.idleKind), result.idleKind)
  assert.ok(result.gatewayChatRequests >= 1)
  assert.equal(result.presetPatchApplied, true)
  assert.equal(result.presetToolsMounted, true)
  assert.match(result.compactReply, /Compacted|上下文已压缩/u)
})
