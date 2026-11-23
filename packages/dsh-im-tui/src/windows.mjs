import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Durable state for one bot window.
 *
 * A window is one bot account and carries exactly one active session. The file
 * lives at `<stateDir>/windows/<username>.json`; keeping one file per account
 * avoids two bot instances racing over a shared document.
 */
export class WindowStore {
  constructor(file) {
    this.file = file;
    this.state = {
      version: 2,
      sessionId: null,
      source: null,
      cwd: null,
      provider: null,
      model: null,
      reasoningEffort: null,
      permissionPreset: null,
      lastError: null,
      updatedAt: null,
    };
  }

  async load() {
    try {
      const text = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.version === 2) {
        this.state = { ...this.state, ...parsed };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return this;
  }

  get() {
    return { ...this.state };
  }

  async set(patch) {
    this.state = {
      ...this.state,
      ...patch,
      version: 2,
      updatedAt: new Date().toISOString(),
    };
    await this.#save();
    return this.get();
  }

  async #save() {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
    await rename(tmp, this.file);
  }
}

export function defaultStateDir(env = process.env) {
  const home = env.DSH_HOME?.trim();
  if (home) return join(home, 'im-tui');
  const osHome = env.HOME || env.USERPROFILE;
  return join(osHome ?? '.', '.dsh', 'im-tui');
}
