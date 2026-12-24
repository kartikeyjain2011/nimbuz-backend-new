import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { MailService } from './mail.service';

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
      create: vi.fn(async ({ data }: { data: Partial<Row> & { key: string } }) => {
        if (rows.has(data.key)) throw new Error('P2002');
        const row = { attempts: 0, nextAttemptAt: new Date(0), lastError: null, status: 'pending', html: '', text: '', to: '', subject: '', ...data } as Row;
        rows.set(data.key, row);
        return row;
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
  const kafka = { enabled: false, running: false, start: vi.fn(), stop: vi.fn(), publish: vi.fn() };
  const svc = new MailService(config, prisma as never, kafka as never, metrics as never, null as never);
  const transport = { name: 'smtp', send: vi.fn(send) };
  (svc as unknown as { transport: typeof transport }).transport = transport;
  return { svc, rows, transport };
}

const mail = { to: 'a@b.c', subject: 'Receipt', html: '<p>x</p>', text: 'x' };

describe('MailService outbox', () => {
  it('sends once per key, even when asked twice or delivered twice', async () => {
    const { svc, rows, transport } = setup(async () => {});
    expect(await svc.sendOnce('receipt:pay_1', mail)).toBe(true);
    expect(await svc.sendOnce('receipt:pay_1', mail)).toBe(false);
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
    const row = rows.get('receipt:pay_3')!;
    for (let i = 0; i < 6; i++) {
      row.nextAttemptAt = new Date(0);
      await svc.deliver('receipt:pay_3');
    }
    expect(row.status).toBe('dead');
    expect(row.lastError).toContain('sender not approved');
  });
});
