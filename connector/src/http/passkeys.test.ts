import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FLOWS, PasskeyService, type WebAuthnLib } from './passkeys.js';

const fakeLib = () => {
  const lib = {
    generateRegistrationOptions: jest.fn(
      async (opts: Record<string, unknown>) => ({
        challenge: 'reg-challenge',
        rp: { id: opts.rpID },
      }),
    ),
    verifyRegistrationResponse: jest.fn(async () => ({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred-1',
          publicKey: new Uint8Array([1, 2, 3]),
          counter: 0,
          transports: ['internal'],
        },
      },
    })),
    generateAuthenticationOptions: jest.fn(async () => ({
      challenge: 'auth-challenge',
    })),
    verifyAuthenticationResponse: jest.fn(async () => ({
      verified: true,
      authenticationInfo: { newCounter: 5 },
    })),
  };
  return lib as unknown as WebAuthnLib & typeof lib;
};

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pk-'));
  let clock = 1_000_000_000_000;
  const lib = fakeLib();
  const make = () =>
    new PasskeyService({
      dataDir,
      rpId: 'mini.example.ts.net',
      origin: 'https://mini.example.ts.net',
      lib,
      now: () => clock,
    });
  return {
    lib,
    make,
    service: make(),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

async function enroll(service: PasskeyService, name = 'MacBook') {
  const token = service.createEnrollmentToken(name);
  const { flowId } = await service.registrationOptions(token);
  return service.finishRegistration(flowId, { id: 'cred-1' } as never);
}

describe('enrollment', () => {
  it('registers a passkey with the token name', async () => {
    const { service } = setup();
    const stored = await enroll(service, 'iPhone');
    expect(stored).toMatchObject({
      id: 'cred-1',
      name: 'iPhone',
      counter: 0,
      publicKey: 'AQID',
    });
    expect(service.list().map((p) => p.id)).toEqual(['cred-1']);
  });

  it('requests discoverable, user-verified credentials for our rpID', async () => {
    const { service, lib } = setup();
    await service.registrationOptions(service.createEnrollmentToken('x'));
    expect(lib.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'mini.example.ts.net',
        authenticatorSelection: expect.objectContaining({
          residentKey: 'required',
          userVerification: 'required',
        }),
      }),
    );
  });

  it('excludes already registered credentials', async () => {
    const { service, lib } = setup();
    await enroll(service);
    await service.registrationOptions(service.createEnrollmentToken('second'));
    expect(lib.generateRegistrationOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        excludeCredentials: [{ id: 'cred-1', transports: ['internal'] }],
      }),
    );
  });

  it('verifies against the expected challenge, origin and rpID', async () => {
    const { service, lib } = setup();
    await enroll(service);
    expect(lib.verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: 'reg-challenge',
        expectedOrigin: 'https://mini.example.ts.net',
        expectedRPID: 'mini.example.ts.net',
        requireUserVerification: true,
      }),
    );
  });

  it('accepts a token only once', async () => {
    const { service } = setup();
    const token = service.createEnrollmentToken('x');
    const { flowId } = await service.registrationOptions(token);
    await service.finishRegistration(flowId, {} as never);
    await expect(service.registrationOptions(token)).rejects.toThrow(/enroll/i);
  });

  it('rejects an expired token', async () => {
    const { service, advance } = setup();
    const token = service.createEnrollmentToken('x');
    advance(11 * 60 * 1000);
    await expect(service.registrationOptions(token)).rejects.toThrow(/enroll/i);
  });

  it('rejects an unknown token', async () => {
    const { service } = setup();
    await expect(service.registrationOptions('nope')).rejects.toThrow(
      /enroll/i,
    );
  });

  it('sees tokens created by another process (admin CLI)', async () => {
    const { make } = setup();
    const server = make();
    const token = make().createEnrollmentToken('cli');
    await expect(server.registrationOptions(token)).resolves.toBeDefined();
  });

  it('does not store a credential when verification fails', async () => {
    const { service, lib } = setup();
    lib.verifyRegistrationResponse.mockResolvedValueOnce({
      verified: false,
    } as never);
    const { flowId } = await service.registrationOptions(
      service.createEnrollmentToken('x'),
    );
    await expect(
      service.finishRegistration(flowId, {} as never),
    ).rejects.toThrow();
    expect(service.list()).toEqual([]);
  });
});

describe('authentication', () => {
  it('succeeds for a known credential and updates the counter', async () => {
    const { service, lib } = setup();
    await enroll(service);
    const { flowId } = await service.authenticationOptions();
    expect(
      await service.finishAuthentication(flowId, { id: 'cred-1' } as never),
    ).toBe(true);
    expect(service.list()[0]).toMatchObject({
      counter: 5,
      lastUsedAt: expect.any(String),
    });
    expect(lib.verifyAuthenticationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: 'auth-challenge',
        expectedRPID: 'mini.example.ts.net',
        requireUserVerification: true,
      }),
    );
  });

  it('fails for an unknown credential', async () => {
    const { service } = setup();
    await enroll(service);
    const { flowId } = await service.authenticationOptions();
    expect(
      await service.finishAuthentication(flowId, { id: 'other' } as never),
    ).toBe(false);
  });

  it('fails when the signature does not verify', async () => {
    const { service, lib } = setup();
    await enroll(service);
    lib.verifyAuthenticationResponse.mockRejectedValueOnce(
      new Error('bad sig'),
    );
    const { flowId } = await service.authenticationOptions();
    expect(
      await service.finishAuthentication(flowId, { id: 'cred-1' } as never),
    ).toBe(false);
  });

  it('uses each challenge once', async () => {
    const { service } = setup();
    await enroll(service);
    const { flowId } = await service.authenticationOptions();
    await service.finishAuthentication(flowId, { id: 'cred-1' } as never);
    expect(
      await service.finishAuthentication(flowId, { id: 'cred-1' } as never),
    ).toBe(false);
  });

  it('expires challenges after 5 minutes', async () => {
    const { service, advance } = setup();
    await enroll(service);
    const { flowId } = await service.authenticationOptions();
    advance(5 * 60 * 1000 + 1);
    expect(
      await service.finishAuthentication(flowId, { id: 'cred-1' } as never),
    ).toBe(false);
  });

  it('fails when no passkey is enrolled', async () => {
    const { service } = setup();
    const { flowId } = await service.authenticationOptions();
    expect(
      await service.finishAuthentication(flowId, { id: 'cred-1' } as never),
    ).toBe(false);
  });
});

describe('management', () => {
  it('removes a passkey', async () => {
    const { service } = setup();
    await enroll(service);
    expect(service.remove('cred-1')).toBe(true);
    expect(service.remove('cred-1')).toBe(false);
    expect(service.list()).toEqual([]);
  });
});

describe('resource limits', () => {
  it('evicts the oldest challenges beyond the cap', async () => {
    const { service } = setup();
    await enroll(service);
    const { flowId } = await service.authenticationOptions();
    for (let i = 0; i < MAX_FLOWS; i++) await service.authenticationOptions();
    expect(
      await service.finishAuthentication(flowId, { id: 'cred-1' } as never),
    ).toBe(false);
  });

  it('validates its state files', () => {
    const { service } = setup();
    expect(() => service.checkState()).not.toThrow();
  });

  it('removing a passkey is reported so callers can revoke tokens', async () => {
    const { service } = setup();
    await enroll(service);
    expect(service.remove('cred-1')).toBe(true);
  });
});

it('keeps the enrollment link usable after a failed attempt', async () => {
  const { service, lib } = setup();
  lib.verifyRegistrationResponse.mockResolvedValueOnce({
    verified: false,
  } as never);
  const token = service.createEnrollmentToken('x');
  const { flowId } = await service.registrationOptions(token);
  await expect(
    service.finishRegistration(flowId, {} as never),
  ).rejects.toThrow();
  await expect(service.registrationOptions(token)).resolves.toBeDefined();
});

it('registers at most one passkey per enrollment link, even in parallel', async () => {
  const { service, lib } = setup();
  const result = (id: string) => ({
    verified: true,
    registrationInfo: {
      credential: { id, publicKey: new Uint8Array([4]), counter: 0 },
    },
  });
  lib.verifyRegistrationResponse
    .mockImplementationOnce((async () => {
      await new Promise((r) => setTimeout(r, 10));
      return result('cred-a');
    }) as never)
    .mockResolvedValueOnce(result('cred-b') as never);
  const token = service.createEnrollmentToken('x');
  const a = await service.registrationOptions(token);
  const b = await service.registrationOptions(token);
  const results = await Promise.allSettled([
    service.finishRegistration(a.flowId, {} as never),
    service.finishRegistration(b.flowId, {} as never),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(service.list()).toHaveLength(1);
});

describe('importPasskeys', () => {
  const eventKit = [
    {
      id: 'ek-1',
      publicKey: 'AQID',
      counter: 0,
      transports: ['hybrid', 'internal'],
      name: '1Password',
      createdAt: '2026-12-13T08:23:00.000Z',
      lastUsedAt: '2026-12-13T08:23:30.000Z',
    },
  ];

  it('copies public keys and marks them as imported', () => {
    const { service } = setup();
    expect(service.importPasskeys(eventKit)).toBe(1);
    const [p] = service.list();
    expect(p).toMatchObject({
      id: 'ek-1',
      publicKey: 'AQID',
      counter: 0,
      transports: ['hybrid', 'internal'],
      name: '1Password（导入）',
    });
    expect(p!.lastUsedAt).toBeUndefined();
  });

  it('skips passkeys that are already present', () => {
    const { service } = setup();
    service.importPasskeys(eventKit);
    expect(service.importPasskeys(eventKit)).toBe(0);
    expect(service.list()).toHaveLength(1);
  });

  it('lets an imported passkey sign in', async () => {
    const { service, lib } = setup();
    service.importPasskeys(eventKit);
    const { flowId } = await service.authenticationOptions();
    expect(
      await service.finishAuthentication(flowId, { id: 'ek-1' } as never),
    ).toBe(true);
    const call = lib.verifyAuthenticationResponse.mock.calls[0] as unknown as [
      { credential: { publicKey: Uint8Array } },
    ];
    expect([...call[0].credential.publicKey]).toEqual([1, 2, 3]);
  });

  it('rejects anything that is not a passkey list, importing nothing', () => {
    const { service } = setup();
    expect(() => service.importPasskeys({})).toThrow(/not a passkey list/);
    expect(() =>
      service.importPasskeys([
        ...eventKit,
        { id: 'x', publicKey: '', counter: 0 },
      ]),
    ).toThrow(/entry 1/);
    expect(() =>
      service.importPasskeys([{ ...eventKit[0], transports: [1] }]),
    ).toThrow(/entry 0/);
    expect(service.list()).toEqual([]);
  });

  it('enrolls new passkeys under a user handle distinct from the EventKit connector', async () => {
    const { service, lib } = setup();
    await service.registrationOptions(service.createEnrollmentToken('x'));
    const opts = lib.generateRegistrationOptions.mock.calls[0]![0] as {
      userID: Uint8Array;
      rpName: string;
    };
    expect(new TextDecoder().decode(opts.userID)).toBe(
      'apple-mail-connector-owner',
    );
    expect(opts.rpName).toBe('Apple Mail Connector');
  });
});
