import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { Mail } from '../mail/mail.service';
import { PurchaseMailService } from '../subscriptions/purchase-mail.service';
import { WaitlistService } from './waitlist.service';

type Row = { id: string; position: number; userId: string; status: 'reserved' | 'failed'; plan: 'pro'; months: number; paymentId: string | null; razorpaySubscriptionId: string | null; failReason: string | null; updatedAt: Date };

function setup() {
  let row: Row | null = null;
  const sent: Mail[] = [];
  const prisma: Record<string, unknown> = {
    $transaction: async (work: (tx: unknown) => unknown) => work(prisma),
    waitlistEntry: {
      findUnique: vi.fn(async () => row),
      findUniqueOrThrow: vi.fn(async () => row!),
      count: vi.fn(async () => (row?.status === 'reserved' ? 1 : 0)),
      createMany: vi.fn(async ({ data: [data] }: { data: Omit<Row, 'id' | 'position' | 'updatedAt'>[] }) => {
        if (row) return { count: 0 };
        row = { ...data, id: 'w1', position: 1, updatedAt: new Date() } as Row;
        return { count: 1 };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { status: string }; data: Partial<Row> }) => {
        if (row?.status !== where.status) return { count: 0 };
        row = { ...row, ...data } as Row;
        return { count: 1 };
      }),
      upsert: vi.fn(async ({ create, update }: { create: Row; update: Partial<Row> }) => (row = row ? ({ ...row, ...update } as Row) : ({ ...create, id: 'w1', position: 1, updatedAt: new Date() } as Row))),
    },
  };
  const users = { ensure: vi.fn(async () => ({ email: 'gamer@example.com', name: 'Asha K' })) };
  const keys = new Set<string>();
  const once = async (key: string, m: Mail) => {
    if (keys.has(key)) return false;
    keys.add(key);
    sent.push(m);
    return true;
  };
  const mail = { sendOnce: vi.fn(once), put: vi.fn((_: unknown, key: string, m: Mail) => once(key, m)), has: vi.fn(async (key: string) => keys.has(key)), drain: vi.fn(async () => {}) };
  const razorpay = { payment: vi.fn(async () => ({ id: 'pay_1', amount: 149900, currency: 'INR', status: 'captured', method: 'upi', created_at: 1_765_000_000 })) };
  const config = { get: () => undefined } as unknown as ConfigService;
  let clerkEmail: string | null = 'buyer.now@example.com';
  const clerk = {
    client: {
      users: {
        updateUserMetadata: vi.fn(async () => ({})),
        getUser: vi.fn(async () => ({
          primaryEmailAddressId: 'e1',
          emailAddresses: clerkEmail ? [{ id: 'e1', emailAddress: clerkEmail }] : [],
          firstName: 'Asha',
          lastName: 'K',
          username: null,
          phoneNumbers: [],
        })),
      },
    },
    setEmail: (e: string | null) => (clerkEmail = e),
  };
  const metrics = { waitlist: { inc: vi.fn() } };
  const svc = new WaitlistService(prisma as never, users as never, mail as never, razorpay as never, config, clerk as never, metrics as never);
  const invoices = { ensure: vi.fn(async (i: { orderId: string }) => ({ id: 'inv_1', number: 'NB/2026-27/000001', orderId: i.orderId })) };
  return { svc, sent, row: () => row, mail, users, razorpay, config, clerk, invoices };
}

const remote = { id: 'sub_1', plan_id: 'plan_x', status: 'active', notes: { userId: 'u1', plan: 'pro', months: '1' } };

describe('purchase receipts', () => {
  it('a waitlist purchase gets one receipt, not a waitlist one and a plan one', async () => {
    const ctx = setup();
    const purchase = new PurchaseMailService(ctx.mail as never, ctx.users as never, ctx.razorpay as never, ctx.config, ctx.invoices as never, ctx.clerk as never);
    await ctx.svc.reserve('u1', remote, 'pay_1');
    await purchase.receipt('u1', { id: 'sub_1', plan: 'pro', months: 1 }, 'pay_1', true);
    expect(ctx.sent.filter((m) => /Payment received|Welcome/.test(m.subject))).toHaveLength(1);
  });

  it('first charge says welcome, renewals say renewal, each payment mailed once', async () => {
    const ctx = setup();
    const purchase = new PurchaseMailService(ctx.mail as never, ctx.users as never, ctx.razorpay as never, ctx.config, ctx.invoices as never, ctx.clerk as never);
    await purchase.receipt('u1', { id: 'sub_1', plan: 'pro', months: 1 }, 'pay_1', true);
    await purchase.receipt('u1', { id: 'sub_1', plan: 'pro', months: 1 }, 'pay_1', true); // webhook after browser verify
    await purchase.receipt('u1', { id: 'sub_1', plan: 'pro', months: 1 }, 'pay_2', false);
    expect(ctx.sent.map((m) => m.subject)).toEqual(['Welcome to Nimbus Pro — payment received', 'Your Nimbus Pro renewal receipt — ₹1,499']);
  });
});

describe('receipt recipient', () => {
  it('goes to the buyer’s current sign-in email, with the invoice attached and billed to them', async () => {
    const ctx = setup();
    const purchase = new PurchaseMailService(ctx.mail as never, ctx.users as never, ctx.razorpay as never, ctx.config, ctx.invoices as never, ctx.clerk as never);
    await purchase.receipt('u1', { id: 'order_1', plan: 'standard', months: 12, currentEnd: new Date('2027-12-12') }, 'pay_9', true);
    const mail = ctx.sent.at(-1)! as typeof ctx.sent[number] & { attachments?: { kind: string; id: string }[] };
    expect(mail.to).toBe('buyer.now@example.com'); // not the stale copy saved at sign-up (gamer@example.com)
    expect(mail.attachments).toEqual([{ kind: 'invoice', id: 'inv_1' }]);
    expect(mail.html).toContain('NB/2026-27/000001');
    expect(mail.html).toContain('Asha K (buyer.now@example.com)');
    expect(ctx.invoices.ensure).toHaveBeenCalledWith(expect.objectContaining({ billedEmail: 'buyer.now@example.com', billedName: 'Asha K', orderId: 'order_1' }));
  });

  it('falls back to the email typed into Razorpay Checkout when the account has none', async () => {
    const ctx = setup();
    ctx.clerk.setEmail(null);
    ctx.razorpay.payment.mockResolvedValueOnce({ id: 'pay_10', amount: 471900, currency: 'INR', status: 'captured', method: 'upi', created_at: 1_765_000_000, email: 'typed@checkout.in', contact: '+919999999999' } as never);
    const purchase = new PurchaseMailService(ctx.mail as never, ctx.users as never, ctx.razorpay as never, ctx.config, ctx.invoices as never, ctx.clerk as never);
    ctx.users.ensure.mockResolvedValueOnce({ email: null, name: null } as never);
    await purchase.receipt('u1', { id: 'order_2', plan: 'standard', months: 12 }, 'pay_10', true);
    expect(ctx.sent.at(-1)!.to).toBe('typed@checkout.in');
  });
});

describe('WaitlistService', () => {
  it('reserving with an existing plan sends only the confirmation, no receipt', async () => {
    const { svc, sent, row } = setup();
    await svc.reserve('u1', remote); // claim: no new payment
    expect(row()?.status).toBe('reserved');
    expect(sent.map((m) => m.subject)).toEqual(["You're on the Nimbus waitlist — spot #1"]);
  });

  it('reserves once and sends the receipt + confirmation exactly once', async () => {
    const { svc, sent, row } = setup();
    await svc.reserve('u1', remote, 'pay_1');
    await svc.reserve('u1', remote, 'pay_1'); // webhook arriving after the browser verify
    expect(row()?.status).toBe('reserved');
    expect(sent.map((m) => m.subject)).toEqual(['Payment received — ₹1,499 for Nimbus Pro', "You're on the Nimbus waitlist — spot #1"]);
    expect(sent[0].html).toContain('pay_1');
  });

  it('sends one failure mail per failed attempt and never downgrades a reserved spot', async () => {
    const { svc, sent, row } = setup();
    await svc.fail('u1', { reason: 'Card declined', plan: 'pro', months: 1, subscriptionId: 'sub_1', paymentId: 'pay_bad' });
    await svc.fail('u1', { reason: 'Card declined', plan: 'pro', months: 1, subscriptionId: 'sub_1', paymentId: 'pay_bad' });
    expect(sent).toHaveLength(1);
    expect(row()?.status).toBe('failed');

    await svc.reserve('u1', remote, 'pay_1'); // retried and paid
    expect(row()?.status).toBe('reserved');
    await svc.fail('u1', { reason: 'late webhook', subscriptionId: 'sub_1' });
    expect(row()?.status).toBe('reserved');
    expect(sent).toHaveLength(3);
  });
});
