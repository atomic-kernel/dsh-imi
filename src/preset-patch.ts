// Inert loader row used for config compatibility with dsh-tui.
//
// The row carries `{ preset, config }`; dsh-imi's core reads active rows with
// this module name while registering the official preset roster. The row itself
// does nothing when it activates.

import { PRESET_PATCH_MODULE } from './presets/meta.js'

export const name = 'dsh-imi-preset-patch'
export { PRESET_PATCH_MODULE }

export function apply(): void {}
