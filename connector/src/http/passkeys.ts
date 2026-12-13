/**
 * http/passkeys.ts
 * WebAuthn passkey enrollment and login for the connector's single owner.
 *
 * `@simplewebauthn/server` is injected (see webauthn.ts) so this module only
 * imports its types; jest never has to load that ESM-only package.
 */

import { createHash, randomBytes } from 'node:crypto';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { JsonStore } from './store.js';

export interface WebAuthnLib {
  generateRegistrationOptions: typeof generateRegistrationOptions;
  verifyRegistrationResponse: typeof verifyRegistrationResponse;
  generateAuthenticationOptions: typeof generateAuthenticationOptions;
  verifyAuthenticationResponse: typeof verifyAuthenticationResponse;
}

export interface StoredPasskey {
  id: string;
  /** base64url-encoded COSE public key */
  publicKey: string;
  counter: number;
  transports?: string[];
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

interface EnrollToken {
  name: string;
  expiresAt: number;
}

interface Flow {
  challenge: string;
  expiresAt: number;
  enrollHash?: string;
}

export const ENROLL_TTL_MS = 10 * 60 * 1000;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Login options are reachable from the internet; bound the challenge map. */
export const MAX_FLOWS = 100;
const USER_NAME = 'owner';
// Stable user handle: one owner, so every passkey belongs to the same user.
// It must differ from the EventKit connector's handle: both connectors share
// one rpID (the host name), and an authenticator replaces an existing
// credential with the same rpID and user handle, which would silently break
// the other connector's passkey.
const USER_ID = new TextEncoder().encode('apple-mail-connector-owner');
const DISPLAY_NAME = 'Apple Mail Connector';

const hash = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

export interface PasskeyServiceOptions {
  dataDir: string;
  rpId: string;
  origin: string;
  lib: WebAuthnLib;
  rpName?: string;
  now?: () => number;
}

export class PasskeyService {
  private readonly now: () => number;
  // Both files are also written by the admin CLI, so never cache them.
  private readonly credentials: JsonStore<StoredPasskey[]>;
  private readonly enrollTokens: JsonStore<Record<string, EnrollToken>>;
  private readonly flows = new Map<string, Flow>();

  constructor(private readonly options: PasskeyServiceOptions) {
    this.now = options.now ?? Date.now;
    this.credentials = new JsonStore<StoredPasskey[]>(
      options.dataDir,
      'credentials.json',
      () => [],
      { cache: false },
    );
    this.enrollTokens = new JsonStore<Record<string, EnrollToken>>(
      options.dataDir,
      'enroll-tokens.json',
      () => ({}),
      { cache: false },
    );
  }

  /** Local-only: called by the admin CLI, never from a network route. */
  createEnrollmentToken(name: string): string {
    const token = randomBytes(24).toString('base64url');
    const now = this.now();
    this.enrollTokens.update((all) => {
      for (const [key, entry] of Object.entries(all)) {
        if (entry.expiresAt <= now) delete all[key];
      }
      all[hash(token)] = { name, expiresAt: now + ENROLL_TTL_MS };
    });
    return token;
  }

  private consumeEnrollToken(tokenHash: string): EnrollToken {
    let entry: EnrollToken | undefined;
    const now = this.now();
    this.enrollTokens.update((all) => {
      const found = all[tokenHash];
      delete all[tokenHash];
      if (found && found.expiresAt > now) entry = found;
    });
    if (!entry) throw new Error('Enrollment link is invalid or expired');
    return entry;
  }

  private validEnrollToken(tokenHash: string): EnrollToken {
    const entry = this.enrollTokens.read()[tokenHash];
    if (!entry || entry.expiresAt <= this.now()) {
      throw new Error('Enrollment link is invalid or expired');
    }
    return entry;
  }

  async registrationOptions(token: string): Promise<{
    options: PublicKeyCredentialCreationOptionsJSON;
    flowId: string;
  }> {
    const enrollHash = hash(token);
    this.validEnrollToken(enrollHash);
    const options = await this.options.lib.generateRegistrationOptions({
      rpName: this.options.rpName ?? DISPLAY_NAME,
      rpID: this.options.rpId,
      userName: USER_NAME,
      userDisplayName: DISPLAY_NAME,
      userID: USER_ID,
      attestationType: 'none',
      excludeCredentials: this.list().map((p) => ({
        id: p.id,
        transports: p.transports,
      })),
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
    });
    return { options, flowId: this.startFlow(options.challenge, enrollHash) };
  }

  async finishRegistration(
    flowId: string,
    response: RegistrationResponseJSON,
  ): Promise<StoredPasskey> {
    const flow = this.takeFlow(flowId);
    if (!flow?.enrollHash) throw new Error('Enrollment session expired');
    const enrollHash = flow.enrollHash;
    // Consume the link before the async verification so parallel attempts
    // with one link cannot both register; restore it if this attempt fails.
    const entry = this.consumeEnrollToken(enrollHash);
    let result: Awaited<ReturnType<WebAuthnLib['verifyRegistrationResponse']>>;
    try {
      result = await this.options.lib.verifyRegistrationResponse({
        response,
        expectedChallenge: flow.challenge,
        expectedOrigin: this.options.origin,
        expectedRPID: this.options.rpId,
        requireUserVerification: true,
      });
      if (!result.verified) throw new Error('Passkey registration failed');
    } catch (error) {
      this.enrollTokens.update((all) => {
        all[enrollHash] = entry;
      });
      throw error;
    }
    // Re-narrow for the type checker (the try block already threw otherwise).
    if (!result.verified) throw new Error('Passkey registration failed');
    const { credential } = result.registrationInfo;
    const stored: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports: credential.transports,
      name: entry.name,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.credentials.update((all) => {
      const index = all.findIndex((p) => p.id === stored.id);
      if (index >= 0) all.splice(index, 1);
      all.push(stored);
    });
    return stored;
  }

  async authenticationOptions(): Promise<{
    options: PublicKeyCredentialRequestOptionsJSON;
    flowId: string;
  }> {
    const options = await this.options.lib.generateAuthenticationOptions({
      rpID: this.options.rpId,
      userVerification: 'required',
    });
    return { options, flowId: this.startFlow(options.challenge) };
  }

  async finishAuthentication(
    flowId: string,
    response: AuthenticationResponseJSON,
  ): Promise<boolean> {
    const flow = this.takeFlow(flowId);
    if (!flow || flow.enrollHash) return false;
    const passkey = this.list().find((p) => p.id === response?.id);
    if (!passkey) return false;
    try {
      const result = await this.options.lib.verifyAuthenticationResponse({
        response,
        expectedChallenge: flow.challenge,
        expectedOrigin: this.options.origin,
        expectedRPID: this.options.rpId,
        requireUserVerification: true,
        credential: {
          id: passkey.id,
          publicKey: new Uint8Array(
            Buffer.from(passkey.publicKey, 'base64url'),
          ),
          counter: passkey.counter,
          transports: passkey.transports as AuthenticatorTransport[],
        },
      });
      if (!result.verified) return false;
      this.credentials.update((all) => {
        const target = all.find((p) => p.id === passkey.id);
        if (target) {
          target.counter = result.authenticationInfo.newCounter;
          target.lastUsedAt = new Date(this.now()).toISOString();
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Local-only (admin CLI): copies passkeys registered with another connector
   * on the same host name, so the same authenticator entry signs in to both.
   * Only public keys are copied. Returns how many were added; ids already
   * present are skipped. Throws if *source* is not a list of passkeys.
   */
  importPasskeys(source: unknown): number {
    if (!Array.isArray(source)) throw new Error('not a passkey list');
    const incoming = source.map((entry, index) => {
      const p = entry as Partial<StoredPasskey> | null;
      if (
        typeof p?.id !== 'string' ||
        !p.id ||
        typeof p.publicKey !== 'string' ||
        !p.publicKey ||
        typeof p.counter !== 'number' ||
        (p.transports !== undefined &&
          !(
            Array.isArray(p.transports) &&
            p.transports.every((t) => typeof t === 'string')
          ))
      ) {
        throw new Error(`entry ${index} is not a valid passkey`);
      }
      const imported: StoredPasskey = {
        id: p.id,
        publicKey: p.publicKey,
        counter: p.counter,
        name: `${typeof p.name === 'string' && p.name ? p.name : 'passkey'}（导入）`,
        createdAt: new Date(this.now()).toISOString(),
      };
      if (p.transports) imported.transports = p.transports;
      return imported;
    });
    let added = 0;
    this.credentials.update((all) => {
      for (const p of incoming) {
        if (all.some((existing) => existing.id === p.id)) continue;
        all.push(p);
        added += 1;
      }
    });
    return added;
  }

  /** Parses every state file; throws a descriptive error if one is broken. */
  checkState(): void {
    this.credentials.read();
    this.enrollTokens.read();
  }

  list(): StoredPasskey[] {
    return this.credentials.read();
  }

  remove(id: string): boolean {
    let removed = false;
    this.credentials.update((all) => {
      const index = all.findIndex((p) => p.id === id);
      if (index >= 0) {
        all.splice(index, 1);
        removed = true;
      }
    });
    return removed;
  }

  private startFlow(challenge: string, enrollHash?: string): string {
    const now = this.now();
    for (const [id, flow] of this.flows) {
      if (flow.expiresAt <= now) this.flows.delete(id);
    }
    while (this.flows.size >= MAX_FLOWS) {
      this.flows.delete(this.flows.keys().next().value as string);
    }
    const flowId = randomBytes(16).toString('base64url');
    this.flows.set(flowId, {
      challenge,
      enrollHash,
      expiresAt: now + CHALLENGE_TTL_MS,
    });
    return flowId;
  }

  private takeFlow(flowId: string): Flow | undefined {
    const flow = this.flows.get(flowId);
    this.flows.delete(flowId);
    if (!flow || flow.expiresAt <= this.now()) return undefined;
    return flow;
  }
}
