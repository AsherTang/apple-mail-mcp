import { fakeClient } from './__fixtures__/fakeBackend.js';
import { MailBackend } from './mailBackend.js';

describe('MailBackend', () => {
  it('connects once, even for concurrent first calls', async () => {
    let connects = 0;
    const client = fakeClient({ instructions: 'hello' });
    const backend = new MailBackend({
      connect: async () => {
        connects += 1;
        return client;
      },
      log: () => {},
    });
    await Promise.all([
      backend.listTools(),
      backend.callTool('list_accounts', {}),
      backend.start(),
    ]);
    expect(connects).toBe(1);
    expect(backend.instructions()).toBe('hello');
  });

  it('passes a long timeout to tool calls', async () => {
    const seen: unknown[] = [];
    const client = fakeClient();
    const original = client.callTool;
    client.callTool = async (params, schema, options) => {
      seen.push(options);
      return original(params, schema, options);
    };
    const backend = new MailBackend({
      connect: async () => client,
      log: () => {},
      callTimeoutMs: 1234,
    });
    await backend.callTool('read_email', { message_id: '1' });
    expect(seen).toEqual([{ timeout: 1234 }]);
  });

  it('reconnects lazily after the child process exits', async () => {
    const clients = [fakeClient(), fakeClient()];
    const logged: string[] = [];
    let n = 0;
    const backend = new MailBackend({
      connect: async () => clients[n++]!,
      log: (l) => logged.push(l),
    });
    await backend.start();
    clients[0]!.onclose?.();
    expect(logged.join('\n')).toMatch(/exited/);
    await backend.callTool('list_accounts', {});
    expect(n).toBe(2);
    expect(clients[1]!.calls).toHaveLength(1);
  });

  it('retries after a failed start', async () => {
    let attempt = 0;
    const backend = new MailBackend({
      retryDelayMs: 0,
      connect: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('python missing');
        return fakeClient();
      },
      log: () => {},
    });
    await expect(backend.start()).rejects.toThrow('python missing');
    await expect(backend.listTools()).resolves.toHaveLength(11);
  });

  it('closes the child and refuses further calls', async () => {
    const client = fakeClient();
    const logged: string[] = [];
    const backend = new MailBackend({
      connect: async () => client,
      log: (l) => logged.push(l),
    });
    await backend.start();
    await backend.close();
    client.onclose?.();
    expect(client.closed).toBe(true);
    expect(logged).toEqual([]);
    await expect(backend.listTools()).rejects.toThrow('backend closed');
  });
});

describe('MailBackend hardening', () => {
  it('validates the tool set on every connect and closes a refused child', async () => {
    const clients = [fakeClient(), fakeClient()];
    let n = 0;
    let validations = 0;
    const backend = new MailBackend({
      connect: async () => clients[n++]!,
      log: () => {},
      retryDelayMs: 0,
      validateTools: () => {
        validations += 1;
        if (validations === 2) throw new Error('extra: compose_email');
      },
    });
    await backend.start();
    clients[0]!.onclose?.();
    await expect(backend.listTools()).rejects.toThrow('compose_email');
    expect(clients[1]!.closed).toBe(true);
  });

  it('closes the child when listing tools fails', async () => {
    const client = fakeClient();
    client.listTools = async () => {
      throw new Error('boom');
    };
    const backend = new MailBackend({
      connect: async () => client,
      log: () => {},
    });
    await expect(backend.start()).rejects.toThrow('boom');
    expect(client.closed).toBe(true);
  });

  it('never keeps a child that exited during startup', async () => {
    const client = fakeClient();
    const original = client.listTools;
    client.listTools = async () => {
      const result = await original();
      client.onclose?.();
      return result;
    };
    const backend = new MailBackend({
      connect: async () => client,
      log: () => {},
    });
    await expect(backend.start()).rejects.toThrow('exited during startup');
  });

  it('fails fast for a while after a failed start instead of respawning', async () => {
    let clock = 0;
    let connects = 0;
    const backend = new MailBackend({
      connect: async () => {
        connects += 1;
        throw new Error('python missing');
      },
      log: () => {},
      now: () => clock,
      retryDelayMs: 5000,
    });
    await expect(backend.start()).rejects.toThrow('python missing');
    await expect(backend.listTools()).rejects.toThrow('restarting');
    expect(connects).toBe(1);
    clock = 6000;
    await expect(backend.listTools()).rejects.toThrow('python missing');
    expect(connects).toBe(2);
  });
});
