import { createSign, generateKeyPairSync } from 'node:crypto';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClerkAuthGuard } from './auth';

const key = (kid: string, modulusLength = 2048) => ({ kid, ...generateKeyPairSync('rsa', { modulusLength }) });
// Clerk's stand-in for outages has a longer key than Clerk itself
const clerk = key('ins_1'), standIn = key('ins_2', 3072), newKey = key('ins_3'), stranger = key('ins_1'), SITE = 'https://site.test';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (by: typeof clerk, o: object = {}, head: object = {}) => {
  const now = Math.floor(Date.now() / 1000), body = `${b64({ alg: 'RS256', typ: 'JWT', kid: by.kid, ...head })}.${b64({ sub: 'user_1', sid: 'sess_1', azp: SITE, iss: 'https://clerk.site.test', iat: now - 5, nbf: now - 5, exp: now + 60, ...o })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(by.privateKey).toString('base64url')}`;
};
const jwks = (...keys: (typeof clerk)[]) => ({ keys: keys.map((k) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' })) });

describe('who is signed in', () => {
  const env: Record<string, string> = { CORS_ORIGINS: SITE, CLERK_SECRET_KEY: 'sk_test_x', CLERK_JWKS: JSON.stringify(jwks(clerk, standIn)) };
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
    for (const t of [token(clerk), token(standIn), token(clerk, {}, { cat: 'cl_B7d4PD111AAA' })]) expect(await ask(t)).toEqual({ userId: 'user_1', sessionId: 'sess_1' });
    expect(net).not.toHaveBeenCalled();
  });

  it('is not taken from a stranger, for another site, after its time, or from another kind of token', async () => {
    vi.stubGlobal('fetch', async () => Response.json(jwks(clerk)));
    const now = Math.floor(Date.now() / 1000);
    for (const t of [token(stranger), token(clerk, { azp: 'https://other.test' }), token(clerk, { exp: now - 60 }), token(clerk, { nbf: now + 600 }), token(clerk, {}, { cat: 'cl_B7d4PD333AAA' }), token(clerk, {}, { alg: 'none' }), 'a.b.c', 'x']) await expect(ask(t), t).rejects.toMatchObject({ status: 401 });
  });

  it('with a key we have not seen yet is asked for at Clerk, so new keys there lock nobody out', async () => {
    const net = vi.fn(async (_url: string | URL | Request) => Response.json(jwks(newKey)));
    vi.stubGlobal('fetch', net);
    expect(await ask(token(newKey))).toEqual({ userId: 'user_1', sessionId: 'sess_1' });
    expect(net).toHaveBeenCalledTimes(1);
  });
});
