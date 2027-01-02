import { createSign, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Reflector } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClerkAuthGuard } from '../auth/auth';
import { InfraController } from '../infra/infra.module';
import { ControlController, ReportController } from '../console/console.module';
import { TrafficController } from '../traffic/traffic.module';
import { WaitlistController } from '../subscriptions/subscriptions.module';
import { GamesController } from '../games/games.controller';
import { AdminGuard, FOR_THE_TEAM } from './admin.guard';
import { ConsoleDoor } from './console-door';

const key = (kid: string) => ({ kid, ...generateKeyPairSync('rsa', { modulusLength: 2048 }) });
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = (by: ReturnType<typeof key>, claims: object, head: object = {}) => {
  const now = Math.floor(Date.now() / 1000), body = `${b64({ alg: 'RS256', typ: 'JWT', kid: by.kid, ...head })}.${b64({ sub: 'somebody', iat: now - 5, nbf: now - 5, exp: now + 60, ...claims })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(by.privateKey).toString('base64url')}`;
};
const jwk = (k: ReturnType<typeof key>) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' });
const settings = (o: Record<string, string | undefined>) => ({ get: (k: string) => o[k], getOrThrow: (k: string) => o[k] }) as never;

describe("the team's console", () => {
  const cloudflare = key('cf-1'), rotated = key('cf-2'), stranger = key('cf-1');
  const AUD = 'aud-of-the-console';
  let server: Server, url: string, asked = 0, published = [jwk(cloudflare)], broken = false;
  const pass = (by = cloudflare, o: object = {}, head: object = {}) => sign(by, { iss: url, aud: [AUD], email: 'admin@test.invalid', ...o }, head);
  const door = (more: Record<string, string | undefined> = {}) => new ConsoleDoor(settings({ NODE_ENV: 'production', CONSOLE_ACCESS_URL: `${url}/`, CONSOLE_ACCESS_AUD: AUD, ...more }));

  beforeAll(async () => {
    server = createServer((req, res) => {
      asked++;
      if (broken || req.url !== '/cdn-cgi/access/certs') return res.writeHead(503).end('no');
      res.end(JSON.stringify({ keys: published }));
    }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => ((asked = 0), (broken = false), (published = [jwk(cloudflare)])));
  afterAll(() => void server.close());

  it('opens for a pass of its own door, and asks for the keys once', async () => {
    const d = door();
    expect(await Promise.all([d.letsIn(pass()), d.letsIn(pass()), d.letsIn(pass())])).toEqual([true, true, true]);
    expect(await d.letsIn(pass(cloudflare, { aud: AUD }))).toBe(true);
    expect(asked).toBe(1);
  });

  it('stays shut for everything else', async () => {
    const d = door(), now = Math.floor(Date.now() / 1000);
    for (const p of [undefined, '', 'x', 'a.b.c', [pass()], pass(stranger), pass(cloudflare, { aud: ['another-application'] }), pass(cloudflare, { aud: undefined }), pass(cloudflare, { iss: 'https://elsewhere.cloudflareaccess.com' }), pass(cloudflare, { exp: now - 60 }), pass(cloudflare, { nbf: now + 600 }), pass(cloudflare, {}, { alg: 'none' })])
      expect(await d.letsIn(p), String(p)).toBe(false);
  });

  it('is shut on live when nobody said which door it is, and there is none on a developer machine', async () => {
    expect(await door({ CONSOLE_ACCESS_AUD: undefined }).letsIn(pass())).toBe(false);
    expect(await door({ CONSOLE_ACCESS_URL: '' }).letsIn(pass())).toBe(false);
    expect(await door({ CONSOLE_ACCESS_URL: undefined, CONSOLE_ACCESS_AUD: undefined, NODE_ENV: 'development' }).letsIn(undefined)).toBe(true);
    // a developer who names one gets one
    expect(await door({ NODE_ENV: 'development' }).letsIn(undefined)).toBe(false);
  });

  it('takes new keys, and lives with the old ones while Cloudflare does not answer', async () => {
    const d = door();
    expect(await d.letsIn(pass())).toBe(true);
    published = [jwk(rotated)];
    const later = Date.now() + 3_700_000, real = Date.now;
    Date.now = () => later;
    try {
      broken = true;
      const long = pass(cloudflare, { exp: Math.floor(later / 1000) + 600 });
      expect(await d.letsIn(long)).toBe(true); // asked, got nothing, the known key is still good
      broken = false;
      Date.now = () => later + 31_000;
      expect(await d.letsIn(pass(rotated, { exp: Math.floor(later / 1000) + 600 }))).toBe(true);
    } finally {
      Date.now = real;
    }
  });

  /* ---------- who is asking, and from where ---------- */

  const clerk = key('ins_1');
  const SITE = 'https://site.test', CONSOLE = 'https://console.test';
  const auth = (more: Record<string, string | undefined> = {}) => new ClerkAuthGuard(new Reflector(), settings({ NODE_ENV: 'production', CORS_ORIGINS: SITE, CONSOLE_ORIGIN: CONSOLE, CLERK_SECRET_KEY: 'sk_test_x', CLERK_JWKS: JSON.stringify({ keys: [jwk(clerk)] }), ...more }));
  const signedIn = (azp?: string) => sign(clerk, { sub: 'user_1', sid: 'sess_1', iss: 'https://clerk.site.test', ...(azp && { azp }) });
  const ask = (guard: ClerkAuthGuard, token: string, where: object) =>
    guard.canActivate({ getHandler: () => () => {}, getClass: () => where, switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }) }) } as never).then(() => 'in', (e: { status: number }) => e.status);

  it('only takes sign-ins that were made in it, and the website takes none of those', async () => {
    class Website {}
    expect(await ask(auth(), signedIn(CONSOLE), ReportController)).toBe('in');
    expect(await ask(auth(), signedIn(SITE), ReportController)).toBe(401);
    expect(await ask(auth(), signedIn(), ReportController)).toBe(401); // one that doesn't say where it was made
    expect(await ask(auth(), signedIn(SITE), Website)).toBe('in');
    expect(await ask(auth(), signedIn(CONSOLE), Website)).toBe(401);
  });

  it('is shut on live when its address is not set', async () => {
    for (const from of [CONSOLE, SITE, undefined]) expect(await ask(auth({ CONSOLE_ORIGIN: undefined }), signedIn(from), ReportController)).toBe(401);
    expect(await ask(auth({ CONSOLE_ORIGIN: undefined, NODE_ENV: 'development' }), signedIn(SITE), ReportController)).toBe('in');
  });

  it('needs the account and the pass, not one of them', async () => {
    const guard = new AdminGuard(settings({ ADMIN_USER_IDS: 'user_1' }), door());
    const may = (userId: string | undefined, p?: string) => guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({ auth: userId && { userId }, headers: { 'x-console-pass': p } }) }) } as never).then(() => 'in', (e: { status: number }) => e.status);
    expect(await may('user_1', pass())).toBe('in');
    expect(await may('user_1')).toBe(403);
    expect(await may('user_1', pass(stranger))).toBe(403);
    expect(await may('user_2', pass())).toBe(403);
    expect(await may(undefined, pass())).toBe(403);
  });

  it('is the only way to everything an admin can see or do', () => {
    const paths = (c: object) => Object.getOwnPropertyNames((c as { prototype: object }).prototype).filter((m) => m !== 'constructor').map((m) => ({ m, f: (c as { prototype: Record<string, object> }).prototype[m] })).filter(({ f }) => Reflect.getMetadata('path', f) !== undefined);
    const locked = (c: object, f: object) => Reflect.getMetadata(FOR_THE_TEAM, f) === true || Reflect.getMetadata(FOR_THE_TEAM, c) === true;
    const guarded = (c: object, f: object) => [...(Reflect.getMetadata('__guards__', f) ?? []), ...(Reflect.getMetadata('__guards__', c) ?? [])].includes(AdminGuard);
    for (const c of [ReportController, ControlController, TrafficController]) for (const { m, f } of paths(c)) expect([m, locked(c, f), guarded(c, f)]).toEqual([m, true, true]);
    // in /infra everything is either signed by our own machines (@Public, with a signature) or for the team
    for (const { m, f } of paths(InfraController)) expect([m, locked(InfraController, f) && guarded(InfraController, f) ? 'team' : Reflect.getMetadata('isPublic', f) ? 'signed' : 'OPEN']).not.toContain('OPEN');
    for (const c of [WaitlistController, GamesController]) for (const { m, f } of paths(c)) expect([m, String(Reflect.getMetadata('path', f))]).toEqual([m, expect.not.stringMatching(/admin|sync/)]);
  });
});
