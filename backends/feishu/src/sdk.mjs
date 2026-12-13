// Lazy loader for the official Feishu SDK. The SDK is an optional runtime
// dependency: importing the backend must not require it, and tests inject a
// fake loader instead of importing the real package.

const PACKAGE = '@larksuiteoapi/node-sdk'
// Not a runtime dependency (its transitive protobufjs postinstall makes DSH's
// pnpm refuse the profile install); see backends/feishu/docs/README.md. Keep the
// version in sync with devDependencies.
const INSTALL_HINT = 'npm install --include=dev --no-save --no-package-lock @larksuiteoapi/node-sdk@1.73.0'

/**
 * Load the official SDK on demand. Kept as a function so tests can replace it
 * and so a missing optional dependency produces one clear startup error.
 */
export async function loadSdk(importModule = (specifier) => import(specifier)) {
  if (typeof importModule !== 'function') {
    throw new TypeError('loadSdk: importModule must be a function')
  }
  try {
    return await importModule(PACKAGE)
  } catch (error) {
    throw new Error(
      `dsh-imi feishu: missing dependency ${PACKAGE}; run "${INSTALL_HINT}" in the dsh-imi package directory`,
      { cause: error },
    )
  }
}

/** Map the backend's domain name to the SDK's `Domain` enum value. */
export function sdkDomain(sdk, domain) {
  const key = domain === 'lark' ? 'Lark' : 'Feishu'
  const value = sdk?.Domain?.[key]
  if (value === undefined) {
    throw new Error(`dsh-imi feishu: ${PACKAGE} does not export Domain.${key}`)
  }
  return value
}
