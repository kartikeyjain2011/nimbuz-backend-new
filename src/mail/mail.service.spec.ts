import type { ConfigService } from '@nestjs/config';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { MailKafka } from './mail.kafka';
import { MailService } from './mail.service';
import { SmtpTransport } from './mail.transport';

type Row = { key: string; to: string; subject: string; html: string; text: string; status: string; attempts: number; nextAttemptAt: Date; lastError: string | null };

/** In-memory MailLog with just enough of Prisma's semantics (conditional updateMany = lease). */
function setup(send: () => Promise<void>) {
  const rows = new Map<string, Row>();
  type Where = { key?: string; status?: string | { in: string[] }; nextAttemptAt?: { lte: Date }; OR?: Where[] };
  const matches = (r: Row, where: Where): boolean =>
    (!where.OR || where.OR.some((w) => matches(r, w))) &&
    (!where.key || r.key === where.key) &&
    (!where.status || (typeof where.status === 'string' ? r.status === where.status : where.status.in.includes(r.status))) &&
    (!where.nextAttemptAt || r.nextAttemptAt <= where.nextAttemptAt.lte);
  const prisma = {
    mailLog: {
      createMany: vi.fn(async ({ data: [data] }: { data: (Partial<Row> & { key: string })[] }) => {
        if (rows.has(data.key)) return { count: 0 };
        rows.set(data.key, { attempts: 0, nextAttemptAt: new Date(0), lastError: null, status: 'pending', html: '', text: '', to: '', subject: '', ...data } as Row);
        return { count: 1 };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Parameters<typeof matches>[1]; data: Partial<Row> }) => {
        let count = 0;
        for (const r of rows.values()) {
          if (!matches(r, where)) continue;
          Object.assign(r, data);
          count++;
        }
        return { count };
      }),
      update: vi.fn(async ({ where, data }: { where: { key: string }; data: Partial<Row> & { attempts?: number | { increment: number } } }) => {
        const r = rows.get(where.key)!;
        const { attempts, ...rest } = data;
        Object.assign(r, rest);
        if (typeof attempts === 'number') r.attempts = attempts;
        else if (attempts) r.attempts += attempts.increment;
        return r;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { key: string } }) => ({ ...rows.get(where.key)! })),
      findMany: vi.fn(async () => [...rows.values()].filter((r) => ['pending', 'queued'].includes(r.status) && r.nextAttemptAt <= new Date())),
      count: vi.fn(async () => 0),
    },
  };
  const env: Record<string, string> = { MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.test', SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'Nimbus <info@playnimbuz.com>' };
  const config = { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] } as unknown as ConfigService;
  const metric = { inc: vi.fn(), set: vi.fn(), startTimer: () => () => 0 };
  const metrics = { mailQueued: metric, mailSent: metric, mailFailed: metric, mailSendSeconds: metric, mailOutboxPending: metric, mailOutboxDead: metric };
  const kafka = { enabled: false, running: false, read: vi.fn(), publish: vi.fn(async (_key: string) => {}) };
  const svc = new MailService(config, prisma as never, kafka as never, metrics as never, null as never, null as never);
  const transport = { name: 'smtp', send: vi.fn(send) };
  (svc as unknown as { transport: typeof transport }).transport = transport;
  return { svc, rows, transport, kafka };
}

const mail = { to: 'a@b.c', subject: 'Receipt', html: '<p>x</p>', text: 'x' };

describe('MailService outbox', () => {
  it('sends once per key, even when asked twice or delivered twice', async () => {
    const { svc, rows, transport } = setup(async () => {});
    expect(await svc.sendOnce('receipt:pay_1', mail)).toBe(true);
    expect(await svc.sendOnce('receipt:pay_1', mail)).toBe(false);
    await svc.drain();
    await svc.deliver('receipt:pay_1'); // e.g. a Kafka redelivery
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(rows.get('receipt:pay_1')?.status).toBe('sent');
  });

  it('keeps a failed mail for retry with backoff, then sends it when OCI recovers', async () => {
    let fail = true;
    const { svc, rows, transport } = setup(async () => {
      if (fail) throw new Error('OCI 503');
    });
    await svc.sendOnce('receipt:pay_2', mail);
    await svc.drain();
    const row = rows.get('receipt:pay_2')!;
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000); // backed off ~1 min

    fail = false;
    row.nextAttemptAt = new Date(0); // time passes
    await svc.drain();
    expect(row.status).toBe('sent');
    expect(transport.send).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last attempt and marks the mail dead', async () => {
    const { svc, rows } = setup(async () => {
      throw new Error('550 sender not approved');
    });
    await svc.sendOnce('receipt:pay_3', mail);
    await svc.drain();
    const row = rows.get('receipt:pay_3')!;
    for (let i = 0; i < 8; i++) {
      row.nextAttemptAt = new Date(0);
      await svc.deliver('receipt:pay_3');
    }
    expect(row.status).toBe('dead');
    expect(row.lastError).toContain('sender not approved');
  });

  it('whoever asks for a mail does not wait for the mail server, and an outbox that fails is not taken for a duplicate', async () => {
    let finish = () => {};
    const { svc, rows, transport } = setup(() => new Promise<void>((r) => (finish = r)));
    const began = Date.now();
    expect(await svc.sendOnce('receipt:pay_4', mail)).toBe(true);
    expect(Date.now() - began).toBeLessThan(100);
    await vi.waitFor(() => expect(transport.send).toHaveBeenCalledTimes(1));
    expect(rows.get('receipt:pay_4')?.status).toBe('pending');
    finish();
    await svc.drain();
    expect(rows.get('receipt:pay_4')?.status).toBe('sent');
    vi.spyOn((svc as unknown as { prisma: { mailLog: { createMany: () => Promise<unknown> } } }).prisma.mailLog, 'createMany').mockRejectedValue(new Error('database gone'));
    await expect(svc.sendOnce('receipt:pay_5', mail)).rejects.toThrow('database gone');
  });

  it('a mail the server has is noted as sent, even if the database stumbles over it', async () => {
    const { svc, rows, transport } = setup(async () => {});
    const log = (svc as unknown as { prisma: { mailLog: { update: (a: unknown) => Promise<unknown> } } }).prisma.mailLog, real = log.update;
    let stumbles = 1;
    log.update = (a) => (stumbles-- > 0 ? Promise.reject(new Error('connection lost')) : real(a));
    await svc.sendOnce('receipt:pay_6', mail);
    await svc.drain();
    expect([rows.get('receipt:pay_6')?.status, transport.send.mock.calls.length]).toEqual(['sent', 1]);
  });
});

describe('the way through Kafka', () => {
  it('carries the key only, and whoever reads it sends the mail, once', async () => {
    const { svc, rows, transport, kafka } = setup(async () => {});
    kafka.running = true;
    await svc.sendOnce('receipt:pay_7', mail);
    await svc.drain();
    expect(kafka.publish.mock.calls).toEqual([['receipt:pay_7']]);
    expect([rows.get('receipt:pay_7')?.status, transport.send.mock.calls.length]).toEqual(['queued', 0]);
    await Promise.all([svc.deliver('receipt:pay_7'), svc.deliver('receipt:pay_7'), svc.deliver('receipt:pay_7')]);
    expect([rows.get('receipt:pay_7')?.status, transport.send.mock.calls.length]).toEqual(['sent', 1]);
  });

  it('a mail that Kafka took and never brought back goes out without it half a minute later', async () => {
    const { svc, rows, transport, kafka } = setup(async () => {});
    kafka.running = true;
    await svc.sendOnce('receipt:pay_8', mail);
    await svc.drain();
    const row = rows.get('receipt:pay_8')!;
    expect(row.nextAttemptAt.getTime() - Date.now()).toBeLessThanOrEqual(30_000);
    row.nextAttemptAt = new Date(0); // half a minute later
    await svc.drain();
    expect([row.status, transport.send.mock.calls.length, kafka.publish.mock.calls.length]).toEqual(['sent', 1, 1]);
  });

  it('a Kafka that does not take it, or is not there, holds no mail up', async () => {
    const { svc, rows, transport, kafka } = setup(async () => {});
    kafka.running = true;
    kafka.publish.mockRejectedValue(new Error('Local: Message timed out'));
    await svc.sendOnce('receipt:pay_9', mail);
    await svc.drain();
    kafka.running = false;
    await svc.sendOnce('receipt:pay_10', mail);
    await svc.drain();
    expect([rows.get('receipt:pay_9')?.status, rows.get('receipt:pay_10')?.status, transport.send.mock.calls.length, kafka.publish.mock.calls.length]).toEqual(['sent', 'sent', 2, 1]);
  });

  it('nothing but ids ever goes there', async () => {
    const send = vi.fn(async () => {}), relay = new MailKafka({ get: () => undefined } as never, { send } as never);
    for (const key of ['receipt:pay_TJkLmN1234', 'waitlist-approved:0b8f6f2e-1c1d-4b5e-9a53-7f2b1c0d9e8f', 'halted:sub-1:1798899807000', 'failed:user_2abcDEF:2027-01-02T14']) await relay.publish(key);
    for (const key of ['welcome:asha@example.com', 'receipt:Asha K', 'x:"text"', '']) await expect(relay.publish(key)).rejects.toThrow('ids only');
    expect(send).toHaveBeenCalledTimes(4);
  });
});

describe('a mail server that takes forever', () => {
  const servers: Server[] = [];
  afterAll(() => servers.forEach((s) => s.close()));
  /** Listens, says what it is told to say, and then nothing any more. */
  const silent = async (greeting?: string) => {
    const seen = { open: 0, closed: 0, heard: '' };
    const server = createServer((c) => {
      seen.open++;
      if (greeting) c.write(greeting);
      c.on('data', (d) => (seen.heard += d.toString())).on('close', () => seen.closed++).on('error', () => {});
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { seen, port: (server.address() as AddressInfo).port };
  };

  it.each([['doesn\'t greet', undefined], ['stops talking after its greeting', '220 mail.test ready\r\n']])('one that %s: the connection is cut, not left open', async (_, greeting) => {
    const { seen, port } = await silent(greeting);
    const t = new SmtpTransport('Nimbus <info@playnimbuz.com>', { host: '127.0.0.1', port, user: 'u', pass: 'p' });
    const began = Date.now();
    await expect(t.send({ ...mail, messageId: 'm@x' }, AbortSignal.timeout(300))).rejects.toThrow();
    expect(Date.now() - began).toBeLessThan(2_000);
    await vi.waitFor(() => expect(seen).toMatchObject({ open: 1, closed: 1 }));
    expect(seen.heard).not.toMatch(/MAIL FROM|DATA/);
  });
});
