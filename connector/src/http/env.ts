/**
 * http/env.ts
 * Shared env-file location for the LaunchAgent and the admin CLI.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ENV_FILE = join(homedir(), '.config', 'apple-mail-connector.env');

/** Loads ENV_FILE into process.env; variables already set win. */
export function loadEnvFile(path: string = ENV_FILE): void {
  if (existsSync(path)) process.loadEnvFile(path);
}
