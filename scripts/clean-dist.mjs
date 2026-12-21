// dist/ 只存放构建产物：构建前先清空，避免改名或删除源码后旧产物残留，并随 npm pack 一起发布。
import { rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const distDir = fileURLToPath(new URL('../dist/', import.meta.url))
rmSync(distDir, { recursive: true, force: true })
