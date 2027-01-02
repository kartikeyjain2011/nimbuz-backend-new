import { BadRequestException } from '@nestjs/common';
import { Webhook } from 'svix';
import { describe, expect, it } from 'vitest';
import { UsersController } from './users.controller';

const secret = `whsec_${Buffer.from('a-key-made-up-for-this-test-only').toString('base64')}`;

function setup(env: Record<string, string> = { CLERK_WEBHOOK_SECRET: secret }) {
  const stored = new Map<string, unknown>();
  const suspicious: Record<string, unknown>[] = [];
  const inbox = {
    receive: async (source: string, id: string, event: string, payload: object) => {
      if (stored.has(id)) return false;
      stored.set(id, { source, event, payload });
      return true;
    },
  };
  const controller = new UsersController(null as never, { get: (k: string) => env[k] } as never, { suspicious: async (e: Record<string, unknown>) => void suspicious.push(e) } as never, inbox as never);
  /** A notice as Clerk sends it, signed with svix itself. */
  const send = (message: object, change: Record<string, string> = {}, at = new Date()) => {
    const body = JSON.stringify(message);
    const headers = { 'svix-id': 'msg_1', 'svix-timestamp': String(Math.floor(at.getTime() / 1000)), 'svix-signature': new Webhook(secret).sign('msg_1', at, body), ...change };
    return controller.clerkWebhook({ rawBody: Buffer.from(body) } as never, headers);
  };
  return { send, stored, suspicious };
}

describe('Clerk webhook', () => {
  it('writes down which account a notice is about, and nothing about the person', async () => {
    const { send, stored } = setup();
    expect(await send({ type: 'user.updated', data: { id: 'user_1', first_name: 'Asha', email_addresses: [{ email_address: 'asha@test.invalid' }] } })).toEqual({ received: true });
    expect(Object.fromEntries(stored)).toEqual({ 'clerk:msg_1': { source: 'clerk', event: 'user.updated', payload: { id: 'user_1' } } });
  });

  it('takes the same notice in once, however often it comes', async () => {
    const { send, stored } = setup();
    const notice = { type: 'user.deleted', data: { id: 'user_1' } };
    expect([await send(notice), await send(notice)]).toEqual([{ received: true }, { received: true, duplicate: true }]);
    expect(stored.size).toBe(1);
  });

  it('keeps of a login who and when', async () => {
    const { send, stored } = setup();
    await send({ type: 'session.created', data: { id: 'sess_1', user_id: 'user_1', created_at: 1_798_000_000_000 } });
    expect([...stored.values()]).toEqual([{ source: 'clerk', event: 'session.created', payload: { id: 'sess_1', userId: 'user_1', at: 1_798_000_000_000 } }]);
  });

  it('refuses a forged notice, an old one sent again, and everything while there is no key; forged ones are noted as tampering', async () => {
    const forged = setup(), notice = { type: 'user.deleted', data: { id: 'user_1' } };
    await expect(forged.send(notice, { 'svix-signature': 'v1,AAAA' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(forged.send(notice, {}, new Date(Date.now() - 10 * 60_000))).rejects.toBeInstanceOf(BadRequestException);
    const noKey = setup({});
    await expect(noKey.send(notice)).rejects.toBeInstanceOf(BadRequestException);
    expect([forged.stored.size, noKey.stored.size, noKey.suspicious.length]).toEqual([0, 0, 0]);
    expect(forged.suspicious).toEqual([{ type: 'tamper.bad_signature', userId: null, reason: 'clerk_webhook' }, { type: 'tamper.bad_signature', userId: null, reason: 'clerk_webhook' }]);
  });
});
