import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  PROFILE_PATCH_TEMPLATE,
  buildInstallArgs,
  hasDshImiRow,
  isEmptyPatchDocument,
  repoRootOf,
  resolveProfileDir,
  validateProfileName,
  writeProfilePatch,
} from '../scripts/setup-profile.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

test('root manifest is a bundle + plugin with declared backend dependencies', () => {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@deepseek-harness-imi/dsh-imi')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.main, './dist/src/index.js')
  assert.equal(manifest.exports['.'], './dist/src/index.js')
  assert.equal(manifest.exports['./preset-patch'], './dist/src/preset-patch.js')
  assert.equal(manifest.exports['./command-catalog'], './dist/src/input/command-catalog.js')
  assert.equal(manifest.exports['./package.json'], './package.json')
  assert.deepEqual(manifest.dsh, { bundle: { patch: './cordis.patch.yml' } })
  assert.equal(manifest.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(typeof manifest.dependencies['@tencent-connect/qqbot-nodejs'], 'string')
  assert.equal(typeof manifest.dependencies['qrcode-terminal'], 'string')
  // The Feishu SDK's transitive protobufjs postinstall makes DSH's pnpm refuse
  // `dsh plugin add` (ERR_PNPM_IGNORED_BUILDS); it must stay out of dependencies.
  assert.equal(manifest.dependencies['@larksuiteoapi/node-sdk'], undefined)
  assert.equal(manifest.peerDependencies, undefined)
  assert.deepEqual(Object.keys(manifest.devDependencies ?? {}), ['@larksuiteoapi/node-sdk', '@types/node', 'tsx', 'typescript'])
  assert.equal(manifest.scripts.test, 'npm run build && npm run typecheck:test && npm run test:core && npm run test:backends')
  assert.equal(manifest.scripts['test:backends'], 'node --import tsx/esm --test backends/*/tests/*.test.ts')
  assert.equal(manifest.scripts['setup-profile'], 'node scripts/setup-profile.mjs')
  // The fake-tui apps and the backend declarations compile into dist/ but stay out
  // of the published package; backend tests are not compiled at all.
  for (const entry of ['dist', '!dist/backends/fake-tui/app', '!dist/backends/**/*.d.ts', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md']) {
    assert.equal(manifest.files.includes(entry), true, `files missing ${entry}`)
  }
})

test('root cordis.patch.yml mounts dsh-imi over an agent-preset roster', () => {
  const patch = readFileSync(join(repoRoot, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /- id: agent-preset-registry\b/)
  assert.match(patch, /name: '@deepseek-ai\/dsh-agent-preset-registry'/)
  assert.match(patch, /default: standard/)
  assert.match(patch, /- id: dsh-imi-cordis-host-runner\b/)
  assert.match(patch, /- id: dsh-imi\b/)
  assert.match(patch, /name: '@deepseek-harness-imi\/dsh-imi'/)
  assert.match(patch, /backend: fake-tui/)
  assert.match(patch, /- id: tool-bash\n  disabled: true/)
  assert.match(patch, /- id: compaction-basic\n  disabled: true/)
  assert.doesNotMatch(patch, /tool-ask-user/)
  assert.doesNotMatch(patch, /timeout/)
})

test('validateProfileName accepts normal names and rejects unsafe/reserved ones', () => {
  for (const name of ['dsh-imi-fake-tui', 'bot1', 'A.b_c-1']) {
    assert.equal(validateProfileName(name), name)
  }
  for (const name of ['', '.', '..', 'node_modules', 'desktop', 'Desktop', 'a/b', 'a\\b', '-x', 7, null, undefined]) {
    assert.throws(() => validateProfileName(name), /invalid profile name/)
  }
})

test('buildInstallArgs uses the current CLI syntax', () => {
  assert.deepEqual(buildInstallArgs('p', '/repo/dsh-imi'), [
    'plugin', '--profile', 'p', 'add', '/repo/dsh-imi',
  ])
  const command = ['dsh', ...buildInstallArgs('p', '/repo/dsh-imi')].join(' ')
  assert.doesNotMatch(command, /--plugin/)
  assert.match(command, /dsh plugin --profile p add \/repo\/dsh-imi/)
})

test('resolveProfileDir honors DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(resolveProfileDir('p', { DSH_HOME: '/tmp/home' }), '/tmp/home/profiles/p')
  assert.equal(resolveProfileDir('p', { DSH_HOME: '  /tmp/home  ' }), '/tmp/home/profiles/p')
  assert.match(resolveProfileDir('p', {}), /\.dsh\/profiles\/p$/)
  assert.match(resolveProfileDir('p', { DSH_HOME: '' }), /\.dsh\/profiles\/p$/)
})

test('repoRootOf returns the directory above scripts/', () => {
  assert.equal(repoRootOf(pathToFileURL('/repo/dsh-imi/scripts/setup-profile.mjs').href), '/repo/dsh-imi')
})

test('isEmptyPatchDocument recognizes the DSH initial template', () => {
  assert.equal(isEmptyPatchDocument(''), true)
  assert.equal(isEmptyPatchDocument('# comment\n[]\n'), true)
  assert.equal(isEmptyPatchDocument('[]'), true)
  assert.equal(isEmptyPatchDocument('# only comments\n'), true)
  assert.equal(isEmptyPatchDocument('- id: dsh-imi\n'), false)
  assert.equal(isEmptyPatchDocument('[]\n- id: x\n'), false)
  assert.equal(isEmptyPatchDocument(undefined), true)
})

test('hasDshImiRow only matches an actual row', () => {
  assert.equal(hasDshImiRow('- id: dsh-imi\n  name: dsh-imi'), true)
  assert.equal(hasDshImiRow('  - id: dsh-imi'), true)
  assert.equal(hasDshImiRow('# - id: dsh-imi'), false)
  assert.equal(hasDshImiRow('- id: dsh-imi-other'), false)
})

test('writeProfilePatch writes / replaces / appends / skips', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-imi-profile-'))
  try {
    const missing = join(dir, 'profiles', 'p', 'cordis.patch.yml')
    const first = writeProfilePatch(missing)
    assert.equal(first.action, 'written')
    const text = readFileSync(missing, 'utf8')
    assert.equal(text, PROFILE_PATCH_TEMPLATE)
    for (const key of ['backend: fake-tui', 'server: 127.0.0.1:7474', 'provider: deepseek-official',
      'model: deepseek-flash', 'reasoningEffort: max', 'permissionPreset: workspace-write',
      'toolSettleDelayMs: 500', 'argsLineWidth: 150', 'toolResultsLineWidth: 500',
      'textResultsLineWidth: 10000', 'separator:', 'markdown: false', 'outputIntervalSec: 0']) {
      assert.equal(text.includes(key), true, `template missing ${key}`)
    }

    // DSH initialization document: replace, not append.
    const initialized = join(dir, 'init.yml')
    writeFileSync(initialized, '# Your patch layer\n[]\n', 'utf8')
    const replaced = writeProfilePatch(initialized)
    assert.equal(replaced.action, 'written')
    assert.equal(readFileSync(initialized, 'utf8'), PROFILE_PATCH_TEMPLATE)

    // Existing unrelated rows: append and keep them.
    const existing = join(dir, 'existing.yml')
    writeFileSync(existing, '- id: other\n  name: other\n', 'utf8')
    const appended = writeProfilePatch(existing)
    assert.equal(appended.action, 'appended')
    const appendedText = readFileSync(existing, 'utf8')
    assert.match(appendedText, /- id: other/)
    assert.match(appendedText, /- id: dsh-imi/)
    assert.equal(appendedText.includes('\n\n- id: dsh-imi'), true)

    // Old unscoped row name: migrate only the module specifier.
    const legacy = join(dir, 'legacy.yml')
    writeFileSync(legacy, "- id: dsh-imi\n  name: dsh-imi\n  config:\n    backend: fake-tui\n", 'utf8')
    const migrated = writeProfilePatch(legacy)
    assert.equal(migrated.action, 'updated')
    assert.match(readFileSync(legacy, 'utf8'), /name: '@deepseek-harness-imi\/dsh-imi'/)
    assert.match(readFileSync(legacy, 'utf8'), /backend: fake-tui/)

    // Existing dsh-imi row: skip and leave the file byte-identical.
    const before = readFileSync(existing, 'utf8')
    const skipped = writeProfilePatch(existing)
    assert.equal(skipped.action, 'skipped')
    assert.equal(readFileSync(existing, 'utf8'), before)

    // dry-run reports the action but writes nothing.
    const dry = join(dir, 'dry.yml')
    const plan = writeProfilePatch(dry, { dryRun: true })
    assert.equal(plan.action, 'written')
    assert.equal(plan.content, PROFILE_PATCH_TEMPLATE)
    assert.throws(() => readFileSync(dry, 'utf8'), /ENOENT/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
