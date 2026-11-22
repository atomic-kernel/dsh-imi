import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Durable mapping between chat groups and DSH sessions.
 * One small JSON file; bindings are written atomically.
 */
export class BindingStore {
  constructor(file) {
    this.file = file;
    this.state = { version: 1, bindings: {} };
  }

  async load() {
    try {
      const text = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.bindings && typeof parsed.bindings === 'object') {
        this.state = parsed;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return this;
  }

  get(groupId) {
    return this.state.bindings[groupId] ?? null;
  }

  entries() {
    return Object.entries(this.state.bindings);
  }

  async set(groupId, binding) {
    const now = new Date().toISOString();
    const previous = this.state.bindings[groupId];
    this.state.bindings[groupId] = {
      ...previous,
      ...binding,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    await this.#save();
    return this.state.bindings[groupId];
  }

  async delete(groupId) {
    if (!this.state.bindings[groupId]) return;
    delete this.state.bindings[groupId];
    await this.#save();
  }

  async #save() {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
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
