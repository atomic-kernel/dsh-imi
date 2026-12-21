// L4 black-box: footer format, metrics placeholders/values, idle aggregate
// footers, and no-footer status/command/prompt bubbles.
//
// Only the public L4 lib entry is imported; the test observes what a user sees
// in `h.bubbles` and never imports the repository `src/` tree or DSH internals.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  startHarness,
  APPROVAL_PREFIX,
  D_IDLE,
  FOOTER_RE,
  exact,
  footerStatus,
  includes,
  isIdleMarker,
  startsWith,
  text,
  toolCall,
} from './lib/index.js'

function footerLine(bubble: string) {
  return bubble.split('\n').find(line => /^ctx .+ · (running|idle) · .+ tps · ttft .+$/u.test(line))
}

test('assistant footer has the four fixed fields in order', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat({
      parts: [text('四字段正文')],
      usage: { inputTokens: 1_000, outputTokens: 10 },
    })

    await h.say('hello')
    const bubble = await h.bubbles.waitFor(includes('四字段正文'))

    assert.match(bubble, FOOTER_RE)
    assert.equal(bubble.split('\n').filter(line => line.startsWith('ctx ')).length, 1)

    const line = footerLine(bubble)
    assert.ok(line, `missing footer line in bubble:\n${bubble}`)
    assert.equal(bubble.endsWith(`\n${line}`), true)

    const fields = line.split(' · ')
    assert.equal(fields.length, 4)
    assert.match(fields[0], /^ctx /u)
    assert.equal(fields[1], 'running')
    assert.match(fields[2], /^.+ tps$/u)
    assert.match(fields[3], /^ttft .+$/u)
  } finally {
    await h.close()
  }
})

test('missing metrics render as placeholders instead of fabricated values', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('no usage'))

    await h.say('hello')
    const bubble = await h.bubbles.waitFor(includes('no usage'))
    const line = footerLine(bubble)
    assert.ok(line, `missing footer line in bubble:\n${bubble}`)

    const fields = line.split(' · ')
    assert.equal(fields.length, 4)
    // status-footer §1: no ctx projection/usage => ctx --/-- (--%); no tps => -- tps.
    assert.equal(fields[0], 'ctx --/-- (--%)')
    assert.equal(fields[1], 'running')
    assert.equal(fields[2], '-- tps')
    // ttft is measured from streaming records and may still be available;
    // if it cannot be computed it must be `--`, never a fake number.
    assert.match(fields[3], /^ttft (?:--|\d+\.\ds)$/u)
  } finally {
    await h.close()
  }
})

test('usage yields ctx as k/window (n%), integer tps and one-decimal ttft', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat({
      // Slowed streaming gives the step a measurable decode window.
      parts: [text('metrics body text', { chunkSize: 2, chunkDelayMs: 15, delayMs: 40 })],
      usage: {
        inputTokens: 60_000,
        outputTokens: 40,
        cacheReadTokens: 200,
        cacheWriteTokens: 100,
      },
    })

    await h.say('hello')
    const bubble = await h.bubbles.waitFor(includes('metrics body text'), { timeoutMs: 20_000 })
    const line = footerLine(bubble)
    assert.ok(line, `missing footer line in bubble:\n${bubble}`)

    const fields = line.split(' · ')
    const ctx = /^ctx (\d+)(k?)\/(\d+)(k?) \((\d+)%\)$/u.exec(fields[0])
    assert.ok(ctx, `unexpected ctx field: ${fields[0]}`)
    const used = Number(ctx[1]) * (ctx[2] ? 1_000 : 1)
    const window = Number(ctx[3]) * (ctx[4] ? 1_000 : 1)
    const percent = Number(ctx[5])

    assert.ok(used >= 60_000, `ctx used should reflect the 60k input usage, got ${used}`)
    assert.ok(window > used, `context window should exceed used (${window} vs ${used})`)
    assert.ok(percent >= 1 && percent <= 999)
    assert.ok(Math.abs(percent - (used / window) * 100) <= 1)

    assert.equal(fields[1], 'running')

    const tps = /^(\d+) tps$/u.exec(fields[2])
    assert.ok(tps, `tps must be an integer, got ${fields[2]}`)
    assert.ok(Number(tps[1]) > 0, 'streamed output should produce a positive tps')

    assert.match(fields[3], /^ttft \d+\.\ds$/u)
  } finally {
    await h.close()
  }
})

test('interval>0 idle aggregate has an idle footer and no separate D marker', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 2 })
  try {
    h.model.chat(
      {
        parts: [
          text('alpha'),
          toolCall('bash', { command: 'sleep 2.5', description: 'Slow tool' }, { id: 'call-idle-footer' }),
        ],
        usage: { inputTokens: 100, outputTokens: 10 },
      },
      { parts: [text('beta')], usage: { inputTokens: 200, outputTokens: 20 } },
    )

    await h.say('go')
    const idle = await h.bubbles.waitFor(text => footerStatus(text) === 'idle', { timeoutMs: 20_000 })

    assert.equal(isIdleMarker(idle), true)
    assert.equal(idle.includes('beta'), true) // last aggregated block
    assert.equal(idle.includes('[工具结果] bash'), true)
    assert.equal(h.bubbles.has(exact(D_IDLE)), false)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.bubbles.last(), idle)

    const line = footerLine(idle)
    assert.ok(line, `missing idle footer line in bubble:\n${idle}`)
    assert.ok(idle.indexOf('beta') < idle.indexOf(line), 'the footer belongs after all blocks')

    // Every earlier visible bubble is a running bubble, not an idle marker.
    for (const bubble of h.bubbles.texts.filter(text => text !== idle)) {
      assert.equal(footerStatus(bubble), 'running')
      assert.equal(isIdleMarker(bubble), false)
    }

    assert.equal(h.user.status, 'idle')
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }
})

test('D, command replies and approval prompt carry no footer', { timeout: 45_000 }, async () => {
  const target = `/tmp/dsh-imi-l4-footer-${process.pid}.txt`
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      { parts: [text('run-one')], usage: { inputTokens: 10, outputTokens: 2 } },
      toolCall(
        'bash',
        {
          command: `target=${target}; printf approved > "$target" && printf approved && rm -f "$target"`,
          description: 'Write an approval marker outside the workspace',
          sandbox_permissions: 'danger-full-access',
          justification: 'Need to write outside the workspace to exercise the approval prompt',
        },
        { id: 'call-approval-footer' },
      ),
      { parts: [text('run-two')], usage: { inputTokens: 20, outputTokens: 2 } },
    )

    await h.say('first')
    const first = await h.bubbles.waitFor(includes('run-one'))
    assert.equal(footerStatus(first), 'running')

    // Single visible block flushed before idle: the idle marker is D itself.
    const idle = await h.bubbles.waitFor(isIdleMarker)
    assert.equal(idle, D_IDLE)
    assert.equal(footerStatus(idle), null)
    assert.equal(isIdleMarker(idle), true)

    await h.input('/status')
    const status = await h.bubbles.waitFor(startsWith('session:'))
    assert.equal(footerStatus(status), null)
    assert.match(status, /^ctx: /mu)
    assert.equal(isIdleMarker(status), false)

    await h.input('/help')
    const help = await h.bubbles.waitFor(startsWith('可用命令：'))
    assert.equal(footerStatus(help), null)
    assert.equal(isIdleMarker(help), false)

    const idleMarkersBefore = h.bubbles.countOf(isIdleMarker)
    await h.say('second')
    const prompt = await h.bubbles.waitFor(startsWith(APPROVAL_PREFIX), { timeoutMs: 15_000 })
    assert.equal(footerStatus(prompt), null)
    assert.equal(isIdleMarker(prompt), false)
    assert.equal(h.bubbles.countOf(isIdleMarker), idleMarkersBefore)

    await h.input('允许')
    const second = await h.bubbles.waitFor(includes('run-two'))
    assert.equal(footerStatus(second), 'running')
  } finally {
    await h.close()
  }
})
