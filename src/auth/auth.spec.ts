import { createSign, generateKeyPairSync } from 'node:crypto';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClerkAuthGuard } from './auth';

const key = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const clerk = key(), standIn = key(), stranger = key(), SITE = 'https://site.test';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (by: typeof clerk, o: object = {}) => {
  const now = Math.floor(Date.now() / 1000), body = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'ins_1' })}.${b64({ sub: 'user_1', sid: 'sess_1', azp: SITE, iss: 'https://clerk.site.test', iat: now - 5, nbf: now - 5, exp: now + 60, ...o })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(by.privateKey).toString('base64url')}`;
};

describe('who is signed in', () => {
  const pem = (k: typeof clerk) => k.publicKey.export({ type: 'spki', format: 'pem' }).toString().replace(/\n/g, '');
  const env: Record<string, string> = { CORS_ORIGINS: SITE, CLERK_SECRET_KEY: 'sk_test_x', CLERK_JWT_KEY: pem(clerk) + pem(standIn) };
  const guard = new ClerkAuthGuard(new Reflector(), { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] } as never);
  const ask = async (t: string) => {
    const req: { headers: object; auth?: object } = { headers: { authorization: `Bearer ${t}` } };
    await guard.canActivate({ getHandler: () => ask, getClass: () => Object, switchToHttp: () => ({ getRequest: () => req }) } as never);
    return req.auth;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('is known without asking Clerk, so an outage there signs nobody out', async () => {
    const net = vi.fn(async () => { throw new Error('no network'); });
    vi.stubGlobal('fetch', net);
    for (const by of [clerk, standIn]) expect(await ask(token(by))).toEqual({ userId: 'user_1', sessionId: 'sess_1' });
    expect(net).not.toHaveBeenCalled();
  });

  it('is not taken from a stranger, for another site or after its time', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ keys: [] }));
    for (const t of [token(stranger), token(clerk, { azp: 'https://other.test' }), token(clerk, { exp: Math.floor(Date.now() / 1000) - 60 }), 'a.b.c']) await expect(ask(t)).rejects.toMatchObject({ status: 401 });
  });
});
