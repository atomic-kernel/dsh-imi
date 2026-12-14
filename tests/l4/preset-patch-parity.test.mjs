// Acceptance: README「迁移三步」的 preset-patch 行在 dsh-imi 与 dsh-tui 两个 profile 下
// compose 结果一致——同一宿主 dsh、同一 config、只换模块名（`@deepseek-harness-tui/dsh-tui/
// preset-patch` → `@deepseek-harness-imi/dsh-imi/preset-patch`）。
//
// 验证手段：`dsh --dump-config`（compose 全部 patch 层、不求值 `!!js`、不 boot）。preset-patch
// 行必须在两个 dump 中逐字节透传（除 name 外 diff 为空），证明 loader 组合对该行无合并/丢键/改写；
// 两前端的应用语义等价由单元测试（readPresetPatches/applyRowPatches）与本套件其余用例保证。
//
// 只对比 dsh@latest + dsh-tui@latest（不做多版本矩阵）。dsh 取 PATH 上已安装者；参考环境：
//   npm install -g --allow-scripts=pnpm,@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs @deepseek-ai/dsh@latest pnpm@latest
// dsh-tui 由本用例自行安装（dsh plugin add @deepseek-harness-tui/dsh-tui@latest，走 npm registry）。
// 缺 dsh/pnpm 或 registry 不可达时 skip。

import test from 'node:test'
import assert from 'node:assert/strict'

import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const TUI_SPEC = '@deepseek-harness-tui/dsh-tui@latest'
const ROW_ID = 'my-preset-patch-standard'
const IMI_PATCH_MODULE = '@deepseek-harness-imi/dsh-imi/preset-patch'
const TUI_PATCH_MODULE = '@deepseek-harness-tui/dsh-tui/preset-patch'

function commandExists(command) {
  try {
    return execFileSync('which', [command], { encoding: 'utf8' }).trim() !== ''
  } catch {
    return false
  }
}

function registryReachable() {
  try {
    execFileSync('npm', ['view', `${TUI_SPEC}`, 'version'], { timeout: 30_000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function skipReason() {
  if (!commandExists('dsh')) return 'dsh not found on PATH'
  if (!commandExists('pnpm')) return 'pnpm not found on PATH (dsh plugin add delegates to pnpm)'
  if (!registryReachable()) return 'npm registry unreachable (cannot self-install dsh-tui@latest)'
  return undefined
}

/** README 迁移示例的 preset-patch 行（只换 name，config 完全不变）。 */
function expectedRow(moduleName) {
  return [
    `- id: ${ROW_ID}`,
    `  name: '${moduleName}'`,
    '  config:',
    '    preset: standard',
    '    config:',
    '      compaction-basic:',
    '        headroomTokens: 0',
  ].join('\n')
}

/** 写进 profile cordis.patch.yml 的 patch 层：insert 列表包住同一行（README 迁移示例原样）。 */
function patchLayer(moduleName) {
  return [
    '- insert:',
    `    - id: ${ROW_ID}`,
    `      name: '${moduleName}'`,
    '      config:',
    '        preset: standard',
    '        config:',
    '          compaction-basic:',
    '            headroomTokens: 0',
  ].join('\n')
}

/** 从 dump 提取 preset-patch 行块：自 `- id: <ROW_ID>` 起到下一个顶层条目/EOF。 */
function extractRow(dump) {
  const lines = dump.split('\n')
  const starts = lines.map((line, index) => (line === `- id: ${ROW_ID}` ? index : -1)).filter(index => index >= 0)
  assert.equal(starts.length, 1, `preset-patch row must appear exactly once (found ${starts.length})`)
  const block = [lines[starts[0]]]
  for (let index = starts[0] + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line !== '' && !line.startsWith(' ') && !line.startsWith('- ')) break
    block.push(line)
  }
  while (block.length > 0 && block.at(-1) === '') block.pop()
  return block.join('\n')
}

test('preset-patch row composes identically under dsh-imi and dsh-tui', { timeout: 420_000, skip: skipReason() }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-imi-parity-'))
  const dshHome = join(root, 'dsh-home')
  const work = join(root, 'work')
  await mkdir(dshHome, { recursive: true })
  await mkdir(work, { recursive: true })
  const stamp = `${process.pid}-${Date.now().toString(36)}`
  const imiProfile = `imi-parity-${stamp}`
  const tuiProfile = `tui-parity-${stamp}`
  const env = { ...process.env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' }

  try {
    // 1) 自安装两个 profile：dsh-imi 取本仓库（当前代码），dsh-tui 取 registry @latest。
    await execFileAsync('dsh', ['plugin', '--profile', imiProfile, 'add', REPO_ROOT],
      { cwd: work, env, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 })
    await execFileAsync('dsh', ['plugin', '--profile', tuiProfile, 'add', TUI_SPEC],
      { cwd: work, env, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 })

    // 2) 写入同一 preset-patch 行（README 迁移示例，只换模块名）。
    await writeFile(join(dshHome, 'profiles', imiProfile, 'cordis.patch.yml'),
      `${patchLayer(IMI_PATCH_MODULE)}\n`, 'utf8')
    await writeFile(join(dshHome, 'profiles', tuiProfile, 'cordis.patch.yml'),
      `${patchLayer(TUI_PATCH_MODULE)}\n`, 'utf8')

    // 3) dump-config：compose 全部 patch 层（不求值 !!js、不 boot）。
    const dump = async (profile) => {
      const { stdout } = await execFileAsync('dsh', ['--profile', profile, '--dump-config'],
        { cwd: work, env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
      return stdout
    }
    const imiDump = await dump(imiProfile)
    const tuiDump = await dump(tuiProfile)

    // 4) 行块逐字节透传：各自等于期望行（= 同 config、只差 name），即两前端一致。
    assert.equal(extractRow(imiDump), expectedRow(IMI_PATCH_MODULE))
    assert.equal(extractRow(tuiDump), expectedRow(TUI_PATCH_MODULE))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
