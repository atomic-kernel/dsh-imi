import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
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

// 允许 import DSH 依赖，但 bare 包名必须出现在 package.json 的依赖段里。
// 匹配 from / import() / 副作用 import / require()；不匹配 require.resolve、import.meta.resolve
//（tests/l4 靠它们从 DSH_INSTALL_DIR 解析，不需要声明）。
const DSH_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](@deepseek-ai\/[^'"]+)['"]/
const RUNTIME_SECTIONS = ['dependencies', 'peerDependencies', 'optionalDependencies']

function walk(dir: string): string[] {
  const files: string[] = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(path))
    else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.ts'))) files.push(path)
  }
  return files
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length
}

function declaredPackages(sections: readonly string[]): Set<string> {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as
    Record<string, Record<string, string> | undefined>
  return new Set(sections.flatMap(section => Object.keys(manifest[section] ?? {})))
}

test('core, backends, tests and tools import only @deepseek-ai packages declared in package.json', () => {
  // 宿主在 dsh 进程内把自己的依赖闭包路由给 profile 插件（research/dsh-profile-resolution.md），
  // 但裸 node 跑的 npm test 没有这层拦截：未声明的导入只会在运行时 ERR_MODULE_NOT_FOUND。
  // src/ 与 backends 的 src/login/app 是发布产物，只认运行时段；tests/ 与 tools/ 在裸 node 下运行，
  // devDependencies 也算已声明。
  const runtimeDeclared = declaredPackages(RUNTIME_SECTIONS)
  const anyScopeDeclared = declaredPackages([...RUNTIME_SECTIONS, 'devDependencies'])
  const files = [
    ...walk(join(repoRoot, 'src')), ...walk(join(repoRoot, 'backends')),
    ...walk(join(repoRoot, 'tests')), ...walk(join(repoRoot, 'tools')),
  ]
  assert.ok(files.length > 0, 'expected source files to scan')
  const violations: string[] = []
  for (const file of files) {
    const rel = relative(repoRoot, file)
    const declared = rel.split(sep).includes('tests') || rel.startsWith(`tools${sep}`)
      ? anyScopeDeclared
      : runtimeDeclared
    const text = readFileSync(file, 'utf8')
    let match: RegExpExecArray | null
    const pattern = new RegExp(DSH_IMPORT.source, 'g')
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1]!.split('/').slice(0, 2).join('/') // 去掉子路径：@deepseek-ai/dsh/x → @deepseek-ai/dsh
      if (!declared.has(name)) violations.push(`${relative(repoRoot, file)}:${lineOf(text, match.index)} ${name}`)
    }
  }
  assert.deepEqual(violations, [])
})

test('core source does not use console', () => {
  const violations: string[] = []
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
