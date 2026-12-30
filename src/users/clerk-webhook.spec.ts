import { BadRequestException } from '@nestjs/common';
import { Webhook } from 'svix';
import { describe, expect, it } from 'vitest';
import { UsersController } from './users.controller';

const secret = `whsec_${Buffer.from('a-key-made-up-for-this-test-only').toString('base64')}`;

function setup(env: Record<string, string> = { CLERK_WEBHOOK_SECRET: secret }) {
  const calls: string[] = [];
  const events: Record<string, unknown>[] = [];
  const suspicious: Record<string, unknown>[] = [];
  const users = {
    upsertFromClerk: async (u: { id: string }) => void calls.push(`upsert ${u.id}`),
    ensure: async (id: string) => void calls.push(`ensure ${id}`),
    remove: async (id: string) => void calls.push(`remove ${id}`),
  };
  const controller = new UsersController(users as never, { get: (k: string) => env[k] } as never, { record: async (e: Record<string, unknown>[]) => void events.push(...e), suspicious: async (e: Record<string, unknown>) => void suspicious.push(e) } as never);
  /** A notice as Clerk sends it, signed with svix itself. */
  const send = (message: object, change: Record<string, string> = {}) => {
    const body = JSON.stringify(message);
    const at = new Date();
    const headers = { 'svix-id': 'msg_1', 'svix-timestamp': String(Math.floor(at.getTime() / 1000)), 'svix-signature': new Webhook(secret).sign('msg_1', at, body), ...change };
    return controller.clerkWebhook({ rawBody: Buffer.from(body) } as never, headers);
  };
  return { send, calls, events, suspicious };
}

describe('Clerk webhook', () => {
  it('records a login with the time Clerk gives, once per sign-in', async () => {
    const { send, calls, events } = setup();
    const at = Date.parse('2026-12-24T14:00:00.000Z');
    expect(await send({ type: 'session.created', data: { id: 'sess_1', user_id: 'user_1', created_at: at } })).toEqual({ received: true });
    expect(calls).toEqual(['ensure user_1']);
    expect(events).toEqual([{ type: 'auth.login', userId: 'user_1', sourceId: 'login:sess_1', data: { signedInAt: '2026-12-24T14:00:00.000Z' } }]);
  });

  it('leaves writing down a sign-up to the step that creates the player, so it happens once whoever is first', async () => {
    const { send, calls, events } = setup();
    await send({ type: 'user.created', data: { id: 'user_1' } });
    expect(calls).toEqual(['upsert user_1']);
    expect(events).toEqual([]);
  });

  it('refuses a forged notice and one without a key; the forged one is noted as tampering', async () => {
    const forged = setup();
    await expect(forged.send({ type: 'user.deleted', data: { id: 'user_1' } }, { 'svix-signature': 'v1,AAAA' })).rejects.toBeInstanceOf(BadRequestException);
    const noKey = setup({});
    await expect(noKey.send({ type: 'user.deleted', data: { id: 'user_1' } })).rejects.toBeInstanceOf(BadRequestException);
    expect([...forged.calls, ...forged.events, ...noKey.calls, ...noKey.events, ...noKey.suspicious]).toEqual([]);
    expect(forged.suspicious).toEqual([{ type: 'tamper.bad_signature', userId: null, reason: 'clerk_webhook' }]);
  });
});
