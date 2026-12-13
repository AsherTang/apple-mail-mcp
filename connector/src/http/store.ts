/**
 * http/store.ts
 * Tiny JSON-file persistence: atomic writes, owner-only permissions.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export interface JsonStoreOptions {
  /**
   * Keep the parsed value in memory after the first read (default true).
   * Turn off for files another process (the admin CLI) also writes.
   */
  cache?: boolean;
}

export class JsonStore<T> {
  private readonly path: string;
  private readonly cache: boolean;
  private value: T | undefined;

  constructor(
    private readonly dir: string,
    private readonly file: string,
    private readonly empty: () => T,
    options: JsonStoreOptions = {},
  ) {
    this.path = join(dir, file);
    this.cache = options.cache !== false;
  }

  read(): T {
    if (this.cache && this.value !== undefined) return this.value;
    const value = this.load();
    if (this.cache) this.value = value;
    return value;
  }

  update(fn: (draft: T) => void): void {
    // Always start from disk when uncached so concurrent writers merge.
    const draft = this.cache ? this.read() : this.load();
    fn(draft);
    this.write(draft);
    if (this.cache) this.value = draft;
  }

  private load(): T {
    if (!existsSync(this.path)) return this.empty();
    const text = readFileSync(this.path, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `State file ${this.file} is corrupt (${detail}); fix or remove ${this.path}`,
      );
    }
    const wantArray = Array.isArray(this.empty());
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) !== wantArray
    ) {
      throw new Error(
        `State file ${this.file} has an unexpected shape; fix or remove ${this.path}`,
      );
    }
    return parsed as T;
  }

  private write(value: T): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
