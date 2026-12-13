import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailApp, type RunResult, runCommand } from './mailApp.js';

type Call = { file: string; args: string[] };

function setup(script: (call: Call, n: number) => RunResult) {
  const calls: Call[] = [];
  const logged: string[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'mail-'));
  const app = new MailApp({
    dataDir,
    log: (l) => logged.push(l),
    run: async (file, args) => {
      const call = { file, args };
      calls.push(call);
      return script(call, calls.length);
    },
    now: () => Date.parse('2026-12-13T00:00:00Z'),
    sleep: async () => {},
  });
  return { app, calls, logged, dataDir };
}

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const fail = (code = 1, stderr = ''): RunResult => ({
  code,
  stdout: '',
  stderr,
});

describe('MailApp.ensureRunning', () => {
  it('does nothing when Mail is running', async () => {
    const { app, calls } = setup(() => ok());
    await app.ensureRunning();
    expect(calls).toEqual([
      {
        file: '/usr/bin/pgrep',
        args: ['-x', '-u', String(process.getuid!()), 'Mail'],
      },
    ]);
  });

  it('launches Mail in the background and waits for it', async () => {
    let running = false;
    const { app, calls, logged } = setup((call, n) => {
      if (call.file === '/usr/bin/open') {
        return ok();
      }
      if (n > 3) running = true;
      return running ? ok() : fail();
    });
    await app.ensureRunning();
    expect(calls[1]).toEqual({
      file: '/usr/bin/open',
      args: ['-g', '-a', 'Mail'],
    });
    expect(logged).toEqual([
      'Mail.app is not running; launching it',
      'Mail.app is running',
    ]);
  });

  it('launches only once for concurrent callers', async () => {
    let running = false;
    const { app, calls } = setup((call) => {
      if (call.file === '/usr/bin/open') {
        running = true;
        return ok();
      }
      return running ? ok() : fail();
    });
    await Promise.all([app.ensureRunning(), app.ensureRunning()]);
    expect(calls.filter((c) => c.file === '/usr/bin/open')).toHaveLength(1);
  });

  it('logs when Mail cannot be launched', async () => {
    const { app, logged } = setup((call) =>
      call.file === '/usr/bin/open'
        ? fail(1, 'Unable to find application')
        : fail(),
    );
    await app.ensureRunning();
    expect(logged[1]).toMatch(/could not launch Mail.app: Unable to find/);
  });

  it('gives up waiting after 20 seconds', async () => {
    const { app, logged } = setup((call) =>
      call.file === '/usr/bin/open' ? ok() : fail(),
    );
    await app.ensureRunning();
    expect(logged[1]).toBe('Mail.app did not start within 20s');
  });
});

describe('MailApp.checkAutomation', () => {
  const osascript = (result: RunResult) => (call: Call) =>
    call.file === '/usr/bin/osascript' ? result : ok();

  it('records a granted permission with the account count', async () => {
    const { app, calls, logged, dataDir } = setup(osascript(ok('4\n')));
    const status = await app.checkAutomation();
    expect(status).toEqual({
      checkedAt: '2026-12-13T00:00:00.000Z',
      automation: 'granted',
      accounts: 4,
    });
    expect(calls[1]!.args).toEqual([
      '-e',
      'tell application "Mail" to count every account',
    ]);
    expect(logged[0]).toBe('Mail automation: granted (4 accounts)');
    expect(app.readStatus()).toEqual(status);
    const file = join(dataDir, 'mail-status.json');
    expect(JSON.parse(readFileSync(file, 'utf8')).automation).toBe('granted');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('recognises a denied Automation permission', async () => {
    const { app, logged } = setup(
      osascript(
        fail(
          1,
          'execution error: Not authorized to send Apple events to Mail. (-1743)',
        ),
      ),
    );
    expect((await app.checkAutomation()).automation).toBe('denied');
    expect(logged[0]).toMatch(/Privacy & Security → Automation → node → Mail/);
  });

  it('reports an unanswered dialog as a timeout', async () => {
    const { app } = setup(osascript(fail(124)));
    expect((await app.checkAutomation()).automation).toBe('timeout');
  });

  it('reports other failures with detail', async () => {
    const { app } = setup(osascript(fail(1, 'boom')));
    expect(await app.checkAutomation()).toMatchObject({
      automation: 'error',
      detail: 'boom',
    });
  });

  it('does not send Apple Events when Mail is not running', async () => {
    const { app, calls } = setup(() => fail());
    expect((await app.checkAutomation()).automation).toBe('mail-not-running');
    expect(calls.some((c) => c.file === '/usr/bin/osascript')).toBe(false);
  });

  it('has no status before the first check', () => {
    const { app } = setup(() => ok());
    expect(app.readStatus()).toBeNull();
  });
});

describe('MailApp.watch', () => {
  it('checks immediately and stops cleanly', async () => {
    const { app, calls } = setup(() => ok());
    app.watch(60);
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    app.stop();
  });
});

describe('runCommand', () => {
  it('returns exit codes and output', async () => {
    expect(
      await runCommand('/bin/sh', ['-c', 'echo hi; exit 3'], 5000),
    ).toEqual({
      code: 3,
      stdout: 'hi\n',
      stderr: '',
    });
    expect((await runCommand('/bin/echo', ['ok'], 5000)).code).toBe(0);
  });

  it('reports a timeout as 124', async () => {
    expect((await runCommand('/bin/sleep', ['5'], 100)).code).toBe(124);
  });
});
