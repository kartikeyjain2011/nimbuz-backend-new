import { of } from 'rxjs';
import { LoginsInterceptor } from './logins.interceptor';

const settle = () => new Promise((r) => setTimeout(r, 5));

describe('logins', () => {
  const setup = (stored: string[] = [], failing = 0) => {
    const written: { sourceId: string; userId: string; data: unknown }[] = [];
    let fails = failing;
    const i = new LoginsInterceptor(
      { playEvent: { findUnique: async ({ where }: { where: { sourceId: string } }) => (stored.includes(where.sourceId) ? { seq: 1n } : null) } } as never,
      { client: { sessions: { getSession: async (id: string) => { if (id === 'gone') throw new Error('404'); return { createdAt: Date.UTC(2026, 11, 24) }; } } } } as never,
      { ensure: async () => ({}) } as never,
      { record: async (e: typeof written) => { if (fails-- > 0) throw new Error('database away'); written.push(...e); } } as never,
    );
    const request = (auth?: { userId: string; sessionId?: string }) => i.intercept({ switchToHttp: () => ({ getRequest: () => ({ auth }) }) } as never, { handle: () => of('ok') });
    return { request, written };
  };

  it('writes each login once, however many requests it makes', async () => {
    const { request, written } = setup();
    for (let n = 0; n < 5; n++) request({ userId: 'u1', sessionId: 's1' });
    request({ userId: 'u1', sessionId: 's2' });
    request(undefined);
    request({ userId: 'u1' });
    await settle();
    expect(written.map((w) => w.sourceId)).toEqual(['login:s1', 'login:s2']);
    expect(written[0]).toMatchObject({ userId: 'u1', data: { signedInAt: '2026-12-24T00:00:00.000Z' } });
  });

  it('leaves a login alone that Clerk already reported', async () => {
    const { request, written } = setup(['login:s1']);
    request({ userId: 'u1', sessionId: 's1' });
    await settle();
    expect(written).toEqual([]);
  });

  it('tries again after a failure, and does without the time if Clerk has none', async () => {
    const { request, written } = setup([], 1);
    request({ userId: 'u1', sessionId: 'gone' });
    await settle();
    expect(written).toEqual([]);
    request({ userId: 'u1', sessionId: 'gone' });
    await settle();
    expect(written).toMatchObject([{ sourceId: 'login:gone', data: { signedInAt: null } }]);
  });
});
