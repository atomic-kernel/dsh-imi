import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const REQUIRED_INJECT = [
  'agents',
  'commands',
  'sessionPersistence',
  'sessionProjections',
  'tokenMeter',
  'workingDirectory',
  'permissionPresets',
  'skills',
  'llm',
  'agentDefaultModel',
  'agentPresets',
  'loader',
]

const DSH_IMPORT = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]@deepseek-ai\//

function walk(dir) {
  const files = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(path))
    else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.ts'))) files.push(path)
  }
  return files
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

test('core and backends have zero @deepseek-ai imports', () => {
  const files = [...walk(join(repoRoot, 'src')), ...walk(join(repoRoot, 'backends'))]
  assert.ok(files.length > 0, 'expected source files to scan')
  const violations = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    let match
    const pattern = new RegExp(DSH_IMPORT.source, 'g')
    while ((match = pattern.exec(text)) !== null) {
      violations.push(`${relative(repoRoot, file)}:${lineOf(text, match.index)}`)
    }
  }
  assert.deepEqual(violations, [])
})

test('core source does not use console', () => {
  const violations = []
  for (const file of walk(join(repoRoot, 'src'))) {
    const text = readFileSync(file, 'utf8')
    if (/\bconsole\s*\./.test(text)) violations.push(relative(repoRoot, file))
  }
  assert.deepEqual(violations, [])
})

test('index.mjs declares the frozen plugin name and required inject list', () => {
  // TS 化（Wave 3）：源文件为 .ts；发布入口改读 dist（见 foundation-profile）。
  const path = join(repoRoot, 'src', 'index.ts')
  const text = readFileSync(path, 'utf8')
  assert.match(text, /export const name = 'dsh-imi'/)
  const block = text.match(/export const inject = \[([\s\S]*?)\]/)
  assert.ok(block, 'inject array not found')
  for (const service of REQUIRED_INJECT) {
    assert.match(block[1], new RegExp(`['"]${service}['"]`), `inject missing ${service}`)
  }
})

test('event skeleton lives under src/events/ (queue, loop, send actor)', () => {
  for (const file of ['src/events/queue.ts', 'src/events/loop.ts', 'src/events/send-actor.ts']) {
    assert.equal(statSync(join(repoRoot, file)).isFile(), true, `missing ${file}`)
  }
  // 旧 src/events.mjs 单文件方案不存在（事件骨架按模块拆分）。
  assert.equal(existsSync(join(repoRoot, 'src', 'events.mjs')), false)
})

test('package entry points exist', () => {
  for (const file of ['src/index.ts', 'src/config.ts', 'src/backends.ts',
    'src/lifecycle.ts', 'cordis.patch.yml', 'scripts/setup-profile.mjs']) {
    assert.equal(statSync(join(repoRoot, file)).isFile(), true, `missing ${file}`)
  }
  // 旧核心端口模块已删除（被 start 注入 input 取代，design output-flow §9）。
  assert.equal(existsSync(join(repoRoot, 'src', 'port.mjs')), false)
})
