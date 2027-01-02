import { createHmac, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Registry } from 'prom-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityLog } from '../activity/activity-log.service';
import { InvoiceService } from '../invoices/invoice.service';
import { MailService } from '../mail/mail.service';
import { MetricsService } from '../metrics/metrics.service';
import { ServicesMetrics } from '../metrics/services.metrics';
import type { PrismaService } from '../prisma/prisma.service';
import { PaymentsComparison } from '../subscriptions/payments-comparison.service';
import { PurchaseMailService } from '../subscriptions/purchase-mail.service';
import { RazorpayService, RZ_EVENTS } from '../subscriptions/razorpay.service';
import { SubscriptionsController } from '../subscriptions/subscriptions.module';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { TrialService } from '../subscriptions/trial.service';
import { changedHours } from '../traffic/traffic.sql';
import { ClerkMessages } from '../users/clerk-messages.service';
import { UsersService } from '../users/users.service';
import { WaitlistService } from '../waitlist/waitlist.service';
import { Inbox, type LetterHandler } from './inbox.service';
import { ServiceChecks } from './service-checks';

type Account = { id: string; primaryEmailAddress: { emailAddress: string } | null; primaryEmailAddressId: string; emailAddresses: { id: string; emailAddress: string }[]; firstName: string | null; lastName: string | null; username: null; imageUrl: string; phoneNumbers: []; createdAt: number; publicMetadata: Record<string, unknown> };
type Payment = { id: string; order_id: string; amount: number; currency: string; status: string; method: string; created_at: number; error_description?: string; notes?: object };

const SECRET = 'webhook-secret', env: Record<string, string> = { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'key-secret', RAZORPAY_WEBHOOK_SECRET: SECRET, RAZORPAY_WEBHOOK_URL: 'https://api.test/v1/webhooks/razorpay', SITE_URL: 'https://site.test', MAIL_TRANSPORT: 'log' };
const config = { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] } as never;
const secondsAgo = (n: number) => Math.floor(Date.now() / 1000) - n;

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('what other services tell us, on PostgreSQL', () => {
  let db: PrismaClient, prisma: PrismaService;
  const rz = { orders: new Map<string, Record<string, unknown>>(), payments: new Map<string, Payment>(), hooks: [] as object[], down: false, odd: '', asked: 0 };
  const clerk = { accounts: new Map<string, Account>(), down: false, wrote: [] as string[] };
  const sent: { to: string; subject: string; messageId: string }[] = [];
  const metrics = new MetricsService();

  /** One API process: the real services, with Razorpay's and Clerk's side and the mail server made up. */
  function api() {
    const events = new ActivityLog(prisma, { get: () => undefined } as never, metrics);
    const checks = new ServiceChecks(prisma, config), inbox = new Inbox(prisma, metrics);
    const ask = <T>(answer: () => T) => (clerk.down ? Promise.reject(new Error('Clerk is down')) : Promise.resolve(answer()));
    const find = (id: string) => ask(() => clerk.accounts.get(id) ?? null);
    const clerkService = {
      find,
      everyone: () => ask(() => [...clerk.accounts.values()]),
      client: { users: {
        getUser: async (id: string) => (await find(id)) ?? Promise.reject(Object.assign(new Error('no such user'), { status: 404 })),
        updateUserMetadata: (id: string, { publicMetadata }: { publicMetadata: Record<string, unknown> }) => ask(() => { clerk.wrote.push(id); const a = clerk.accounts.get(id); if (a) a.publicMetadata = { ...a.publicMetadata, ...publicMetadata }; }),
      } },
    } as never;
    const users = new UsersService(prisma, clerkService, { release: async () => null } as never, events);
    const invoices = new InvoiceService(prisma), razorpay = new RazorpayService(config);
    const mail = new MailService(config, prisma, { enabled: false, running: false, stop: async () => {} } as never, metrics, invoices, checks);
    (mail as unknown as { transport: object }).transport = { name: 'smtp', send: async (m: (typeof sent)[number]) => void sent.push(m) };
    const mails = new PurchaseMailService(mail, users, razorpay, config, invoices, clerkService);
    const waitlist = new WaitlistService(prisma, users, mail, razorpay, config, clerkService, metrics);
    const trial = new TrialService(prisma, razorpay, users, mails, clerkService, events);
    const subs = new SubscriptionsService(prisma, razorpay, users, clerkService, waitlist, mails, metrics, { cached: (_: string, __: number, f: () => unknown) => f(), del: async () => {} } as never, trial, events);
    const payments = new PaymentsComparison(prisma, razorpay, subs, inbox, checks, config), people = new ClerkMessages(prisma, clerkService, users, events, inbox, checks);
    const controller = new SubscriptionsController(subs, razorpay, null as never, config, invoices, events, inbox);
    payments.onModuleInit();
    people.onModuleInit();
    /** As Razorpay sends it. */
    const tell = (event: string, payload: object, o: { id?: string; secret?: string } = {}) => {
      const raw = Buffer.from(JSON.stringify({ event, payload }));
      return controller.webhook({ rawBody: raw, body: JSON.parse(raw.toString()), ip: '203.0.113.9' } as never, createHmac('sha256', o.secret ?? SECRET).update(raw).digest('hex'), o.id ?? `evt_${randomUUID()}`);
    };
    const look = (service: 'razorpay' | 'clerk') => checks.look({ service, look: (l) => (service === 'razorpay' ? payments.compare(l) : people.compare(l)) });
    return { events, inbox, users, mail, subs, tell, look, people, checks };
  }

  const person = (id: string, o: Partial<Account> & { mail?: string | null } = {}) => {
    const mail = o.mail === undefined ? `${id}@test.invalid` : o.mail;
    const a: Account = { id, primaryEmailAddress: mail ? { emailAddress: mail } : null, primaryEmailAddressId: 'e', emailAddresses: mail ? [{ id: 'e', emailAddress: mail }] : [], firstName: 'Asha', lastName: 'K', username: null, imageUrl: 'https://img.test/a', phoneNumbers: [], createdAt: Date.now() - 3600_000, publicMetadata: {}, ...o };
    clerk.accounts.set(id, a);
    return a;
  };
  let n = 0;
  /** Somebody pays. The page may be closed right after. */
  const pay = (userId: string | null, o: { plan?: string; kind?: string; status?: string; ago?: number; amount?: number; order?: string; waitlist?: boolean } = {}) => {
    const k = `${Date.now().toString(36)}${++n}`, orderId = o.order ?? `order_${k}`, amount = (o.amount ?? 4719) * 100, status = o.status ?? 'captured';
    if (!o.order) rz.orders.set(orderId, { id: orderId, amount, amount_paid: 0, currency: 'INR', status: 'attempted', notes: userId ? { userId, plan: o.plan ?? 'standard', kind: o.kind ?? 'purchase', months: '12', founding: '1', ...(o.waitlist && { waitlist: '1' }) } : [] });
    const p: Payment = { id: `pay_${k}`, order_id: orderId, amount, currency: 'INR', status, method: 'upi', created_at: secondsAgo(o.ago ?? 600), ...(status === 'failed' && { error_description: 'Declined by the bank' }) };
    rz.payments.set(p.id, p);
    if (status === 'captured') Object.assign(rz.orders.get(orderId)!, { status: 'paid', amount_paid: amount });
    return { orderId, paymentId: p.id, about: { payment: { entity: { ...p, email: 'buyer@test.invalid', contact: '+910000000000', vpa: 'buyer@upi', card: { last4: '1111' } } } } };
  };
  const plan = async (userId: string) => (await db.subscription.findUnique({ where: { userId } }))?.plan ?? null;
  const mailsTo = (userId: string) => sent.filter((m) => m.to === `${userId}@test.invalid`).map((m) => m.subject);
  const letters = () => db.webhookEvent.findMany({ orderBy: { receivedAt: 'asc' } });
  const settled = async (a: ReturnType<typeof api>) => {
    await a.inbox.drain();
    await a.mail.drain();
  };

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    prisma = db as PrismaService;
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      if (u.hostname !== 'api.razorpay.com') return real(input, init);
      rz.asked++;
      if (rz.down) return Response.json({ error: { code: 'SERVER_ERROR', description: 'try later' } }, { status: 503 });
      const [, , what, id, more] = u.pathname.split('/'), no = () => Response.json({ error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } }, { status: 400 });
      if (what === 'webhooks') return Response.json({ items: rz.hooks });
      // as the real one: no times before the year 2000, and no orders older than 180 days
      if (Number(u.searchParams.get('from') ?? 1e9) < 946_684_800) return Response.json({ error: { code: 'BAD_REQUEST_ERROR', description: 'from must be between 946684800 and 4765046400.', field: 'from' } }, { status: 400 });
      if (what === 'orders' && id === rz.odd) return Response.json({ error: { code: 'BAD_REQUEST_ERROR', description: 'something nobody expected' } }, { status: 400 });
      if (what === 'orders' && [...rz.payments.values()].some((p) => p.order_id === id && p.created_at < secondsAgo(180 * 86_400))) return Response.json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Order older than 180 days, please use reports' } }, { status: 400 });
      if (what === 'orders') return !rz.orders.has(id) ? no() : Response.json(more === 'payments' ? { items: [...rz.payments.values()].filter((p) => p.order_id === id) } : rz.orders.get(id));
      if (what === 'payments' && !id) return Response.json({ items: [...rz.payments.values()].filter((p) => p.created_at >= Number(u.searchParams.get('from'))).slice(Number(u.searchParams.get('skip')), Number(u.searchParams.get('skip')) + 100) });
      const p = rz.payments.get(id);
      if (!p) return no();
      if (more === 'capture') Object.assign(p, { status: 'captured' }) && Object.assign(rz.orders.get(p.order_id)!, { status: 'paid', amount_paid: p.amount });
      return Response.json(p);
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });
  beforeEach(async () => {
    rz.orders.clear(); rz.payments.clear(); clerk.accounts.clear();
    Object.assign(rz, { down: false, odd: '', hooks: [{ id: 'h', url: env.RAZORPAY_WEBHOOK_URL, active: true, events: Object.fromEntries(RZ_EVENTS.map((e) => [e, true])) }] });
    clerk.down = false; clerk.wrote.length = 0; sent.length = 0;
    // only ever on this throwaway database (checked above)
    await db.$executeRawUnsafe(`ALTER TABLE "PlayEvent" DISABLE TRIGGER USER`);
    await db.$executeRawUnsafe(`TRUNCATE "WebhookEvent", "ServiceCheck", "WorkerLease", "PlayEvent", "MailLog", "Invoice", "Payment", "User" CASCADE`);
    await db.$executeRawUnsafe(`ALTER TABLE "PlayEvent" ENABLE TRIGGER USER`);
  });

  describe('the letter box', () => {
    const box = (handler: LetterHandler) => {
      const i = new Inbox(prisma, metrics);
      i.on('razorpay', handler);
      return i;
    };

    it('takes a message in once and has it handled once, with two processes at it', async () => {
      const done: string[] = [], handler: LetterHandler = async (l) => (done.push(l.id), await new Promise((r) => setTimeout(r, 20)), 'ok');
      const [a, b] = [box(handler), box(handler)];
      expect(await Promise.all([a.receive('razorpay', 'e1', 'order.paid', {}), b.receive('razorpay', 'e1', 'order.paid', {})]).then((r) => r.sort())).toEqual([false, true]);
      for (let i = 2; i < 30; i++) await a.receive('razorpay', `e${i}`, 'order.paid', {});
      await Promise.all([a.drain(), b.drain(), a.drain(), b.drain()]);
      expect(done.sort()).toEqual(Array.from({ length: 29 }, (_, i) => `e${i + 1}`).sort());
      expect((await letters()).every((l) => l.handledAt && l.attempts === 1 && l.result === 'ok')).toBe(true);
    });

    it('a new message is due at once, not only at the next round', async () => {
      const a = box(async () => 'ok');
      for (let i = 1; i <= 80; i++) {
        await a.receive('razorpay', `e${i}`, 'order.paid', {});
        await a.drain();
        expect(await db.webhookEvent.count({ where: { handledAt: { not: null } } })).toBe(i);
      }
    });

    it('tries again when it fails, and says so when it gives up', async () => {
      let works = false;
      const i = box(async () => { if (!works) throw new Error('the other side is down'); return 'ok'; });
      const due = () => db.$executeRawUnsafe(`UPDATE "WebhookEvent" SET "nextAttemptAt" = now() - interval '1 second' WHERE "nextAttemptAt" IS NOT NULL`);
      await i.receive('razorpay', 'e1', 'order.paid', {});
      await i.drain();
      expect((await letters())[0]).toMatchObject({ handledAt: null, attempts: 1, lastError: 'the other side is down' });
      expect((await letters())[0].nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 5_000);
      await i.drain(); // not before its time
      expect((await letters())[0].attempts).toBe(1);
      works = true; await due(); await i.drain();
      expect((await letters())[0]).toMatchObject({ attempts: 2, lastError: null, result: 'ok' });

      works = false;
      await i.receive('razorpay', 'e2', 'order.paid', {});
      for (let k = 0; k < 12; k++) { await i.drain(); await due(); }
      expect((await letters())[1]).toMatchObject({ handledAt: null, nextAttemptAt: null, attempts: 8 });
      const registry = new Registry(), numbers = new ServicesMetrics(prisma, registry);
      await numbers.refresh();
      const of = async (name: string) => Object.fromEntries((await registry.getSingleMetric(name)!.get()).values.map((v) => [v.labels.service, v.value]));
      expect([(await of('nimbus_service_messages_failed')).razorpay, (await of('nimbus_service_messages_waiting')).razorpay, (await of('nimbus_service_messages_failed')).clerk]).toEqual([1, 0, 0]);
      expect(Date.now() / 1000 - (await of('nimbus_service_message_last_timestamp_seconds')).razorpay).toBeLessThan(30);
    });

    it('what a process left behind when it died is taken over', async () => {
      await db.$executeRawUnsafe(`INSERT INTO "WebhookEvent" ("id", "event", "payload", "attempts", "nextAttemptAt") VALUES ('e1', 'order.paid', '{}', 1, now() - interval '1 second')`);
      await box(async () => 'ok').drain();
      expect((await letters())[0]).toMatchObject({ attempts: 2, result: 'ok' });
    });
  });

  describe('Razorpay', () => {
    it('a customer who closes the page right after paying gets the plan, the spot, one receipt with invoice, and no more when told again', async () => {
      const a = api(), b = api();
      person('user_1');
      const { orderId, paymentId, about } = pay('user_1', { waitlist: true });
      expect(await a.tell('payment.captured', about, { id: 'evt_1' })).toEqual({ ok: true });
      await settled(a);
      expect(await plan('user_1')).toBe('standard');
      expect(await db.waitlistEntry.findUnique({ where: { userId: 'user_1' } })).toMatchObject({ status: 'reserved', paymentId });
      expect(await db.payment.findUnique({ where: { id: paymentId } })).toMatchObject({ userId: 'user_1', status: 'captured', amount: 471900, razorpaySubscriptionId: orderId });
      expect(mailsTo('user_1').sort()).toEqual(['Welcome to Nimbus Standard — payment received', `You're on the Nimbus waitlist — spot #${(await db.waitlistEntry.findFirstOrThrow()).position}`].sort());
      expect(clerk.accounts.get('user_1')!.publicMetadata).toMatchObject({ subscription: { plan: 'standard', status: 'active', subscriptionId: orderId }, waitlist: { status: 'reserved' } });
      const before = await db.subscription.findUnique({ where: { userId: 'user_1' } });

      // the same message again, its sister (order.paid) and another process
      expect(await a.tell('payment.captured', about, { id: 'evt_1' })).toEqual({ ok: true, duplicate: true });
      await b.tell('order.paid', { ...about, order: { entity: { id: orderId } } });
      await Promise.all([settled(a), settled(b)]);
      expect(await db.subscription.findUnique({ where: { userId: 'user_1' } })).toEqual(before);
      expect([sent.length, await db.invoice.count(), await db.playEvent.count({ where: { type: 'subscription.charged' } })]).toEqual([2, 1, 1]);
      // nothing about the person is kept of the message
      expect(JSON.stringify(await letters())).not.toMatch(/buyer|\+91|1111|upi/);
    });

    it('browser, messages and comparison at the same moment: once', async () => {
      const a = api(), b = api();
      person('user_1');
      await a.look('razorpay'); // the first look: from now on it may book
      const { orderId, paymentId, about } = pay('user_1', { ago: 200 });
      await db.$executeRawUnsafe(`UPDATE "ServiceCheck" SET "since" = now() - interval '1 hour'`);
      const signature = createHmac('sha256', 'key-secret').update(`${orderId}|${paymentId}`).digest('hex');
      await Promise.all([a.subs.verifyOrder('user_1', orderId, paymentId, signature), b.subs.verifyOrder('user_1', orderId, paymentId, signature), a.tell('payment.captured', about), b.tell('order.paid', { ...about, order: { entity: { id: orderId } } }), b.look('razorpay')]);
      await Promise.all([settled(a), settled(b)]);
      expect([await db.playEvent.count({ where: { type: 'subscription.charged' } }), await db.invoice.count(), sent.length]).toEqual([1, 1, 1]);
    });

    it('a message that comes late does not undo what was bought since', async () => {
      const a = api();
      person('user_1');
      const first = pay('user_1');
      await a.subs.settle(first.orderId);
      const second = pay('user_1', { plan: 'performance', kind: 'upgrade', amount: 4130 });
      await a.subs.settle(second.orderId);
      const now = await db.subscription.findUnique({ where: { userId: 'user_1' } });
      expect(now).toMatchObject({ plan: 'performance', razorpaySubscriptionId: second.orderId });
      await a.tell('payment.captured', first.about);
      await settled(a);
      expect(await db.subscription.findUnique({ where: { userId: 'user_1' } })).toEqual(now);
      expect((await letters())[0].result).toBe('paid, was booked already');
      expect(sent).toHaveLength(2);
    });

    it('refuses what Razorpay did not sign, and is not impressed by orders that do not exist or are not ours', async () => {
      const a = api();
      person('user_1');
      const { about } = pay('user_1');
      await expect(a.tell('payment.captured', about, { secret: 'guessed' })).rejects.toMatchObject({ status: 400 });
      expect([await db.webhookEvent.count(), await plan('user_1'), await db.playEvent.count({ where: { type: 'tamper.bad_signature' } })]).toEqual([0, null, 1]);
      await a.tell('payment.captured', { payment: { entity: { id: 'pay_x', order_id: 'order_doesNotExist01' } } });
      await a.tell('payment.captured', pay(null).about);
      await settled(a);
      expect((await letters()).map((l) => l.result)).toEqual(['an order Razorpay does not know: nothing done', 'an order that was not made here: nothing done']);
      expect(sent).toHaveLength(0);
    });

    it('loses nothing while Razorpay is down', async () => {
      const a = api();
      person('user_1');
      const { orderId, paymentId, about } = pay('user_1');
      rz.down = true;
      expect(await a.tell('payment.captured', about)).toEqual({ ok: true }); // Razorpay gets its answer all the same
      await settled(a);
      const signature = createHmac('sha256', 'key-secret').update(`${orderId}|${paymentId}`).digest('hex');
      await expect(a.subs.verifyOrder('user_1', orderId, paymentId, signature)).rejects.toMatchObject({ response: { code: 'PAYMENT_CONFIRMING' } });
      expect([await plan('user_1'), await a.look('razorpay')]).toEqual([null, null]);
      expect(await db.serviceCheck.findUnique({ where: { service: 'razorpay' } })).toMatchObject({ okAt: null, lastError: expect.stringContaining('Razorpay answered 503 SERVER_ERROR try later') });
      expect((await letters())[0].lastError).toContain('503'); // the real reason, not the sentence for customers
      rz.down = false;
      await db.$executeRawUnsafe(`UPDATE "WebhookEvent" SET "nextAttemptAt" = now() - interval '1 second'`);
      await settled(a);
      expect([await plan('user_1'), sent.length]).toEqual(['standard', 1]);
    });

    it('an invoice is never written with a guessed amount', async () => {
      const a = api();
      person('user_1');
      const { orderId } = pay('user_1');
      const payment = RazorpayService.prototype, real = Object.getOwnPropertyDescriptor(payment, 'payment');
      const razorpay = (a.subs as unknown as { razorpay: RazorpayService }).razorpay, ask = razorpay.payment;
      razorpay.payment = () => Promise.reject(new Error('no answer'));
      await expect(a.subs.settle(orderId)).rejects.toThrow('no answer'); // comes back later
      expect([await plan('user_1'), await db.invoice.count(), await db.mailLog.count()]).toEqual(['standard', 0, 0]);
      razorpay.payment = ask;
      expect(await a.subs.settle(orderId)).toBe('paid, was booked already');
      await a.mail.drain();
      expect([(await db.invoice.findFirstOrThrow()).total, sent.length, real]).toEqual([471900, 1, undefined]);
    });

    it('a payment that failed: one mail, and none when it is long ago', async () => {
      const a = api();
      person('user_1'); person('user_2');
      const fresh = pay('user_1', { status: 'failed', waitlist: true }), old = pay('user_2', { status: 'failed', ago: 9 * 3600 });
      for (const p of [fresh, fresh, old]) await a.tell('payment.failed', p.about);
      await settled(a);
      expect([mailsTo('user_1'), mailsTo('user_2')]).toEqual([['Your Nimbus waitlist payment didn’t go through'], []]);
      expect(await db.playEvent.count({ where: { type: 'payment.failed' } })).toBe(2);
      // the second attempt at the same order worked: nobody hears of a failure any more
      const again = pay('user_2', { order: old.orderId });
      await a.tell('payment.failed', old.about);
      await settled(a);
      expect([await plan('user_2'), mailsTo('user_2')]).toEqual(['standard', ['Welcome to Nimbus Standard — payment received']]);
      expect(await db.payment.count({ where: { userId: 'user_2' } })).toBe(2);
      expect(again.orderId).toBe(old.orderId);
    });

    it('the first comparison only tells; later ones make up for what was paid since, and only for that', async () => {
      const a = api();
      person('user_1'); person('user_2'); person('user_3');
      const old = pay('user_1', { ago: 20 * 86_400 }), booked = pay('user_2', { ago: 7200 });
      await a.subs.settle(booked.orderId);
      await db.payment.deleteMany();
      pay(null, { ago: 90 * 86_400, amount: 1999 });
      const ancient = pay(null, { ago: 200 * 86_400, amount: 699 });
      await a.mail.drain();
      sent.length = 0;
      const first = await a.look('razorpay');
      expect(first!.open.map((d) => d.kind).sort()).toEqual(['not_booked', 'not_from_here', 'not_from_here', 'not_in_the_list']);
      expect(first!.open.find((d) => d.amount === 699)).toMatchObject({ id: `…${ancient.paymentId.slice(-6)}`, note: 'Razorpay no longer shows its order' });
      expect([first!.repaired, await plan('user_1'), await db.payment.count(), sent.length]).toEqual([0, null, 0, 0]);

      const lost = pay('user_3', { ago: 400 });
      await db.$executeRawUnsafe(`UPDATE "ServiceCheck" SET "since" = now() - interval '10 minutes'`);
      pay('user_3', { ago: 30, plan: 'performance' }); // a moment ago: the browser is still at it
      const second = await a.look('razorpay');
      await a.mail.drain();
      expect(second).toMatchObject({ repaired: 2, open: [{ kind: 'not_booked', id: `…${old.paymentId.slice(-6)}`, amount: 4719, note: 'player …user_1' }] });
      expect([await plan('user_3'), await plan('user_1'), mailsTo('user_3'), mailsTo('user_1')]).toEqual(['standard', null, ['Welcome to Nimbus Standard — payment received'], []]);
      expect((await db.payment.findMany({ orderBy: { createdAt: 'asc' } })).map((p) => p.id)).toEqual([booked.paymentId, lost.paymentId]);
      expect(await a.look('razorpay')).toMatchObject({ repaired: 0, open: [{ kind: 'not_booked' }] });
    });

    it('one payment that cannot be looked up does not keep us from booking the others', async () => {
      const a = api();
      person('user_1'); person('user_2');
      await a.look('razorpay');
      await db.$executeRawUnsafe(`UPDATE "ServiceCheck" SET "since" = now() - interval '1 day'`);
      const odd = pay('user_1');
      pay('user_2');
      rz.odd = odd.orderId;
      expect(await a.look('razorpay')).toMatchObject({ repaired: 1, open: [{ kind: 'cannot_look', id: `…${odd.paymentId.slice(-6)}`, note: expect.stringContaining('something nobody expected') }] });
      expect([await plan('user_1'), await plan('user_2')]).toEqual([null, 'standard']);
      rz.odd = '';
      expect([await a.look('razorpay').then((f) => f!.repaired), await plan('user_1')]).toEqual([1, 'standard']);
    });

    it('notices: money the bank holds, a receipt that is missing, money given back, an account that is gone, a webhook that is off', async () => {
      const a = api();
      for (const id of ['user_1', 'user_2', 'user_3']) person(id);
      await a.look('razorpay');
      await db.$executeRawUnsafe(`UPDATE "ServiceCheck" SET "since" = now() - interval '1 day'`);
      const held = pay('user_1', { status: 'authorized' }), noReceipt = pay('user_2'), back = pay('user_3'), gone = pay('user_gone');
      for (const p of [noReceipt, back]) await a.subs.settle(p.orderId);
      await db.mailLog.delete({ where: { key: `receipt:${noReceipt.paymentId}` } });
      rz.payments.get(back.paymentId)!.status = 'refunded';
      rz.hooks = [{ id: 'h', url: env.RAZORPAY_WEBHOOK_URL, active: false, events: {} }];
      const found = await a.look('razorpay');
      expect(found!.open.map((d) => [d.kind, d.id ?? null])).toEqual([['given_back_but_plan_runs', `…${back.paymentId.slice(-6)}`], ['cannot_book', `…${gone.paymentId.slice(-6)}`], ['webhook_off', null]]);
      expect([await plan('user_1'), rz.payments.get(held.paymentId)!.status, await a.mail.has(`receipt:${noReceipt.paymentId}`)]).toEqual(['standard', 'captured', true]);
      expect((await db.payment.findUniqueOrThrow({ where: { id: gone.paymentId } })).userId).toBeNull();
      rz.hooks = [];
      expect((await a.look('razorpay'))!.open.at(-1)).toEqual({ kind: 'webhook_missing' });
    });
  });

  describe('Clerk', () => {
    it('takes over what Clerk says now, whatever the message said and in whatever order they come', async () => {
      const a = api(), tell = (event: string, id: string) => a.people.message({ event, payload: { id } });
      const asha = person('user_1');
      expect(await tell('user.updated', 'user_1')).toBe('taken over');
      asha.firstName = 'Usha';
      expect([await tell('user.updated', 'user_1'), await tell('user.created', 'user_1')]).toEqual(['taken over', 'taken over']);
      expect(await db.user.findUnique({ where: { id: 'user_1' } })).toMatchObject({ name: 'Usha K', createdAt: new Date(asha.createdAt) });
      // a deletion is only believed when the account is really gone
      expect([await tell('user.deleted', 'user_1'), await db.user.count()]).toEqual(['the account is still there: nothing done', 1]);
      clerk.accounts.clear();
      expect([await tell('user.created', 'user_1'), await tell('user.deleted', 'user_1'), await tell('user.deleted', 'user_1'), await db.user.count()]).toEqual(['no such account any more: nothing done', 'account gone, removed here too', 'account gone, was not here', 0]);
      expect([await db.playEvent.count({ where: { type: 'user.created' } }), await db.mailLog.count()]).toEqual([1, 0]);
      clerk.down = true;
      await expect(tell('user.updated', 'user_1')).rejects.toThrow('Clerk is down'); // stays in the letter box
    });

    it('somebody who deleted the account and signs up again with the same address is let in', async () => {
      const a = api();
      person('user_old', { mail: 'same@test.invalid' });
      await a.users.ensure('user_old');
      clerk.accounts.delete('user_old'); // and we never heard of it
      person('user_new', { mail: 'same@test.invalid' });
      expect(await a.users.ensure('user_new')).toMatchObject({ id: 'user_new', email: 'same@test.invalid' });
      expect((await db.user.findUniqueOrThrow({ where: { id: 'user_old' } })).email).toBeNull();
      expect((await a.look('clerk'))!.open).toEqual([{ kind: 'gone_at_clerk', id: '…er_old' }]);
      await a.look('clerk');
      expect(await db.user.count()).toBe(2); // told, never deleted
    });

    it('finds who is missing: first it only tells, then it adds them, and nobody gets a mail', async () => {
      const a = api(), signedUp = Date.now() - 9 * 86_400_000;
      person('user_1'); person('user_2', { createdAt: signedUp }); person('user_3', { mail: null });
      person('user_4', { createdAt: Date.now() - 5_000 }); // the message is on its way
      await a.users.ensure('user_1');
      expect(await a.look('clerk')).toMatchObject({ checked: 4, repaired: 0, open: [{ kind: 'missing_here', id: '…user_2' }, { kind: 'missing_here', id: '…user_3' }] });
      expect(await db.user.count()).toBe(1);
      clerk.accounts.get('user_1')!.firstName = 'Usha';
      expect(await a.look('clerk')).toMatchObject({ repaired: 3, open: [] });
      expect((await db.user.findMany({ orderBy: { id: 'asc' } })).map((u) => [u.id, u.name])).toEqual([['user_1', 'Usha K'], ['user_2', 'Asha K'], ['user_3', 'Asha K']]);
      expect([await db.userStats.count(), await db.mailLog.count(), clerk.wrote.length]).toEqual([3, 0, 0]);
      expect(await a.look('clerk')).toMatchObject({ repaired: 0, open: [] });
      // the hour they signed up in is worked out again
      await db.$executeRawUnsafe(`INSERT INTO "TrafficState" VALUES ('test', now(), now() - interval '20 days', now(), now()) ON CONFLICT DO NOTHING`);
      const hours = await db.$transaction((tx) => changedHours(tx, new Date(Date.now() - 60_000), new Date()));
      await db.$executeRawUnsafe(`DELETE FROM "TrafficState" WHERE "environment" = 'test'`);
      expect(hours.some((h) => signedUp - h.getTime() >= 0 && signedUp - h.getTime() < 3600_000)).toBe(true);
    });

    it("brings the website's copy of plan and spot back in line", async () => {
      const a = api(), b = person('user_1');
      const { orderId } = pay('user_1', { waitlist: true });
      await a.users.ensure('user_1');
      clerk.down = true; // the plan is given all the same
      const asleep = (a.subs as unknown as { users: UsersService }).users;
      vi.spyOn(asleep, 'ensure').mockResolvedValue({} as never);
      await a.subs.settle(orderId);
      expect([await plan('user_1'), b.publicMetadata]).toEqual(['standard', {}]);
      clerk.down = false;
      b.publicMetadata = { library: 1, subscription: { plan: 'standard', pendingPlan: 'basic' } };
      await a.look('clerk'); // only tells
      expect(clerk.wrote).toEqual([]);
      expect(await a.look('clerk')).toMatchObject({ repaired: 1, open: [] });
      expect(b.publicMetadata).toMatchObject({ library: 1, subscription: { subscriptionId: orderId, plan: 'standard', status: 'active', pendingPlan: null }, waitlist: { status: 'reserved' } });
      expect(await a.look('clerk')).toMatchObject({ repaired: 0 });
    });
  });

  describe('mail', () => {
    it('goes out once each, however many processes send', async () => {
      const all = [api(), api(), api()];
      for (const a of all) (a.mail as unknown as { transport: object }).transport = { name: 'smtp', send: async (m: (typeof sent)[number]) => (await new Promise((r) => setTimeout(r, Math.random() * 15)), void sent.push(m)) };
      await db.mailLog.createMany({ data: Array.from({ length: 60 }, (_, i) => ({ key: `test:${i}`, to: `p${i}@test.invalid`, subject: `s${i}`, status: 'pending' as const, nextAttemptAt: new Date(Date.now() - 1000) })) });
      await Promise.all([...all, ...all].map((a) => a.mail.drain()));
      expect(sent.map((m) => m.to).sort()).toEqual(Array.from({ length: 60 }, (_, i) => `p${i}@test.invalid`).sort());
      expect(new Set(sent.map((m) => m.messageId)).size).toBe(60);
      expect(await db.mailLog.count({ where: { status: 'sent', attempts: 1 } })).toBe(60);
    });

    it('says when the mail server does not let us in, and how long mails have been waiting', async () => {
      const a = api(), t = { name: 'smtp', send: async () => { throw new Error('no connection'); }, check: async () => { throw new Error('login refused'); } };
      (a.mail as unknown as { transport: object }).transport = t;
      await a.mail.sendOnce('test:1', { to: 'p@test.invalid', subject: 's', html: '', text: '' });
      await a.mail.drain();
      await db.$executeRawUnsafe(`UPDATE "MailLog" SET "createdAt" = now() - interval '20 minutes'`);
      expect(await a.checks.look({ service: 'mail', look: () => a.mail.compare() })).toBeNull();
      const registry = new Registry(), numbers = new ServicesMetrics(prisma, registry), mail = async (name: string) => (await registry.getSingleMetric(`nimbus_service_${name}`)!.get()).values.find((v) => v.labels.service === 'mail')?.value;
      await numbers.refresh();
      expect([await mail('messages_waiting'), await mail('check_ok'), await mail('check_ok_timestamp_seconds'), await mail('messages_failed')]).toEqual([1, 0, undefined, 0]);
      expect(await mail('messages_oldest_seconds')).toBeGreaterThan(1190);
      t.check = async () => {};
      expect(await a.checks.look({ service: 'mail', look: () => a.mail.compare() })).toMatchObject({ open: [], also: { sent: 0 } });
      await numbers.refresh();
      expect(await mail('check_ok')).toBe(1);
    });
  });

  it('a look is taken by one process, in its turn', async () => {
    const looks: number[] = [], job = { service: 'clerk' as const, everyMs: 400, look: async () => (looks.push(Date.now()), { checked: 1, repaired: 0, open: [] }) };
    const all = Array.from({ length: 4 }, () => new ServiceChecks(prisma, config));
    await Promise.all(all.map((c) => c.turn(job)));
    await Promise.all(all.map((c) => c.turn(job)));
    expect(looks).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 450));
    await Promise.all(all.map((c) => c.turn(job)));
    expect(looks).toHaveLength(2);
  });
});
