/**
 * http/mailApp.ts
 * Keeps Mail.app running and records whether this process may automate it.
 *
 * All mail access goes through AppleScript (Apple Events to Mail), so macOS
 * needs one grant: Privacy & Security → Automation → node → Mail. The first
 * Apple Event from the LaunchAgent shows the consent dialog on the Mac's
 * screen; until someone clicks Allow, calls wait or fail with -1743.
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { JsonStore } from './store.js';

export type RunResult = { code: number; stdout: string; stderr: string };
export type Runner = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<RunResult>;

export const runCommand: Runner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code =
          error == null
            ? 0
            : typeof error.code === 'number'
              ? error.code
              : error.killed
                ? 124
                : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export type AutomationStatus =
  | 'granted'
  | 'denied'
  | 'timeout'
  | 'mail-not-running'
  | 'error';

export interface StatusFile {
  checkedAt: string;
  automation: AutomationStatus;
  accounts?: number;
  detail?: string;
}

/** Mail's Apple Event error codes we act on. */
const NOT_AUTHORIZED = /-1743\b/; // errAEEventNotPermitted
const USER_CANCELED = /-128\b/;

export interface MailAppOptions {
  dataDir: string;
  log: (line: string) => void;
  run?: Runner;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class MailApp {
  private readonly run: Runner;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly status: JsonStore<Partial<StatusFile>>;
  private timer: NodeJS.Timeout | null = null;
  private launching: Promise<void> | null = null;

  constructor(private readonly options: MailAppOptions) {
    this.run = options.run ?? runCommand;
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.status = new JsonStore<Partial<StatusFile>>(
      options.dataDir,
      'mail-status.json',
      () => ({}),
      { cache: false },
    );
  }

  async isRunning(): Promise<boolean> {
    // Only this user's Mail: another logged-in user's copy is no use to us.
    const uid = String(process.getuid?.() ?? '');
    return (
      (await this.run('/usr/bin/pgrep', ['-x', '-u', uid, 'Mail'], 5000))
        .code === 0
    );
  }

  /** Launches Mail in the background (no focus change) if it is not running. */
  ensureRunning = async (): Promise<void> => {
    if (await this.isRunning()) return;
    if (!this.launching) {
      this.launching = (async () => {
        this.options.log('Mail.app is not running; launching it');
        const opened = await this.run(
          '/usr/bin/open',
          ['-g', '-a', 'Mail'],
          15000,
        );
        if (opened.code !== 0) {
          this.options.log(
            `could not launch Mail.app: ${opened.stderr.trim() || `exit ${opened.code}`}`,
          );
          return;
        }
        for (let i = 0; i < 40; i++) {
          if (await this.isRunning()) {
            this.options.log('Mail.app is running');
            return;
          }
          await this.sleep(500);
        }
        this.options.log('Mail.app did not start within 20s');
      })().finally(() => {
        this.launching = null;
      });
    }
    await this.launching;
  };

  /**
   * Sends one harmless Apple Event (count accounts). On first run this is
   * what makes macOS ask for the Automation permission; the answer is logged
   * and written to mail-status.json for `pnpm connector:status`.
   */
  async checkAutomation(timeoutMs = 300_000): Promise<StatusFile> {
    let result: StatusFile;
    if (!(await this.isRunning())) {
      result = this.record('mail-not-running');
    } else {
      const r = await this.run(
        '/usr/bin/osascript',
        ['-e', 'tell application "Mail" to count every account'],
        timeoutMs,
      );
      const accounts = Number(r.stdout.trim());
      if (r.code === 0 && Number.isInteger(accounts)) {
        result = this.record('granted', { accounts });
      } else if (
        NOT_AUTHORIZED.test(r.stderr) ||
        USER_CANCELED.test(r.stderr)
      ) {
        result = this.record('denied', { detail: r.stderr.trim() });
      } else if (r.code === 124) {
        result = this.record('timeout');
      } else {
        result = this.record('error', {
          detail: r.stderr.trim() || `exit ${r.code}`,
        });
      }
    }
    const advice: Partial<Record<AutomationStatus, string>> = {
      denied:
        'allow it in System Settings → Privacy & Security → Automation → node → Mail',
      timeout: 'nobody answered the macOS permission dialog on the Mac',
    };
    this.options.log(
      `Mail automation: ${result.automation}${result.accounts !== undefined ? ` (${result.accounts} accounts)` : ''}${advice[result.automation] ? ` — ${advice[result.automation]}` : ''}${result.detail ? ` [${result.detail}]` : ''}`,
    );
    return result;
  }

  private record(
    automation: AutomationStatus,
    extra: Partial<StatusFile> = {},
  ): StatusFile {
    const value: StatusFile = {
      checkedAt: new Date(this.now()).toISOString(),
      automation,
      ...extra,
    };
    try {
      this.status.update((draft) => {
        for (const key of Object.keys(draft)) {
          delete (draft as Record<string, unknown>)[key];
        }
        Object.assign(draft, value);
      });
    } catch (error) {
      this.options.log(
        `could not write ${join(this.options.dataDir, 'mail-status.json')}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return value;
  }

  /** Last recorded automation check, or null if none yet. */
  readStatus(): StatusFile | null {
    const value = this.status.read();
    return 'automation' in value ? (value as StatusFile) : null;
  }

  /** Checks now, then every *intervalSec* seconds. */
  watch(intervalSec: number): void {
    void this.ensureRunning();
    this.timer = setInterval(
      () => void this.ensureRunning(),
      intervalSec * 1000,
    );
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
