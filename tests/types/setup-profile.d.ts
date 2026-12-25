// scripts/setup-profile.mjs 是未类型化的纯 .mjs 脚本（不在 tsconfig include 内，且 scripts/ 旁不能加
// 声明文件）；这里只声明 tests/foundation-profile.test.ts 消费的使用面。参数按实现的运行时校验放宽为
// unknown（用例故意传 7/null/undefined 等非法值）。
declare module '*/scripts/setup-profile.mjs' {
  export function validateProfileName(name: unknown): string
  export function validateBackendName(name: unknown): string
  export function profilePatchTemplate(backend: string): string
  export function repoRootOf(scriptUrl?: string): string
  export function buildInstallArgs(profile: string, repoRoot: string): string[]
  export function resolveProfileDir(profile: string, env?: Record<string, string | undefined>): string
  export function resolveDshCommand(env?: Record<string, string | undefined>): { command: string; prefix: string[] }
  export function isEmptyPatchDocument(content: unknown): boolean
  export function hasDshImiRow(content: string): boolean
  export function writeProfilePatch(
    patchPath: string,
    options: { dryRun?: boolean; template: string },
  ): { action: string; content?: string }
}
