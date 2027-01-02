import { Injectable, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Inbox } from '../outside/inbox.service';
import { ServiceChecks, tail, type Difference, type Found, type Look } from '../outside/service-checks';
import { reason } from '../outside/within';
import { PrismaService } from '../prisma/prisma.service';
import { RazorpayService, RZ_EVENTS, type RzPayment } from './razorpay.service';
import { SubscriptionsService } from './subscriptions.service';

const EVERY_MS = 10 * 60_000;
const DAYS_BACK = 35;
/** Paid a moment ago: the browser and Razorpay's message are still on their way. */
const ON_ITS_WAY_MS = 3 * 60_000;

const paidAt = (p: RzPayment) => (p.created_at ?? 0) * 1000;
const about = (p: RzPayment, kind: string, note?: string): Difference => ({ kind, id: tail(p.id), at: new Date(paidAt(p)).toISOString().slice(0, 16) + 'Z', amount: p.amount / 100, note });

/**
 * Every ten minutes: is every payment at Razorpay also in our books? For the customer who closes the page right after
 * paying, and for messages that never come. Looks back 35 days, the very first time at everything.
 *
 * The first look only tells. And what was paid before it is never booked by itself, however late it turns up: that gives
 * somebody a plan and sends a mail, so a person decides (`open`).
 */
@Injectable()
export class PaymentsComparison implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly razorpay: RazorpayService,
    private readonly subs: SubscriptionsService,
    private readonly inbox: Inbox,
    private readonly checks: ServiceChecks,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    this.inbox.on('razorpay', (l) => this.subs.message(l));
    this.checks.every('razorpay', EVERY_MS, (l) => this.compare(l));
  }

  async compare({ first, since }: Look): Promise<Found> {
    const now = Date.now();
    const payments = await this.razorpay.paymentsSince(first ? new Date(0) : new Date(now - DAYS_BACK * 86_400_000));
    const known = await this.known(payments);
    const open: Difference[] = [], also = { paid: 0, elsewhere: 0 };
    let repaired = 0;
    const one = async (p: RzPayment) => {
      const at = paidAt(p), k = known.get(p.id)!, tell = (kind: string, note?: string) => void open.push(about(p, kind, note));
      if (p.status === 'captured') also.paid++;
      if (p.status === 'created' || now - at < ON_ITS_WAY_MS) return;

      const order = !k.booked && !(p.status === 'failed' && k.listed) && p.order_id ? await this.razorpay.findOrder(p.order_id) : null;
      if (!k.booked && !(order?.notes?.userId && order.notes.plan)) {
        // the account is used for other things too, and was before this system
        if (p.status === 'captured') {
          also.elsewhere++;
          if (first) tell('not_from_here', p.invoice_id ? 'of an auto-renewing subscription' : !p.order_id ? 'without an order' : order ? 'an order without a player' : 'Razorpay no longer shows its order');
        }
        return;
      }
      const who = `player ${tail(k.userId ?? order?.notes?.userId)}`;
      // paid, but something is missing: the plan itself, or what follows from it
      const missing = p.status === 'captured' ? (!k.booked ? 'not_booked' : !k.receipt && at > since.getTime() ? 'no_receipt' : null) : p.status === 'authorized' && order?.status !== 'paid' && !k.booked ? 'not_fetched' : null;
      if (missing) {
        if (first || at < since.getTime()) tell(missing, who);
        else
          await this.subs.settle(p.order_id!).then(
            async () => {
              const after = (await this.known([p])).get(p.id)!;
              if (after.booked && after.receipt) repaired++;
              else tell(missing, who);
            },
            (e: Error) => tell('cannot_book', `${who}: ${reason(e)}`),
          );
        return;
      }
      // money given back: whether the plan goes too is for a person to say
      if (p.status === 'refunded' && k.active) tell('given_back_but_plan_runs', who);
      // only the customer's own list of payments: gives nobody anything
      if (k.listed !== p.status) {
        if (first) tell('not_in_the_list', `${p.status}, ${who}`);
        else {
          await this.subs.listPayments(k.userId ?? order!.notes!.userId, p.order_id ?? '', [p]);
          repaired++;
        }
      }
    };
    for (const p of payments)
      await one(p).catch((e: Error) => {
        // no answer at all: the whole look comes again. One odd payment doesn't keep us from looking at the others
        if (e instanceof ServiceUnavailableException) throw e;
        open.push(about(p, 'cannot_look', reason(e)));
      });
    await this.webhook(open);
    return { checked: payments.length, repaired, open, also };
  }

  /** What our books say about these payments. */
  private async known(payments: RzPayment[]) {
    const list = JSON.stringify(payments.map((p) => ({ id: p.id, o: p.order_id ?? '' })));
    const rows = await this.prisma.$queryRaw<{ id: string; booked: boolean; receipt: boolean; active: boolean; listed: string | null; userId: string | null }[]>(Prisma.sql`
      SELECT p.id, s."userId" IS NOT NULL OR t."userId" IS NOT NULL OR i."id" IS NOT NULL OR e."seq" IS NOT NULL OR w."userId" IS NOT NULL AS booked,
        EXISTS (SELECT 1 FROM "MailLog" m WHERE m."key" = 'receipt:' || p.id) AS receipt,
        COALESCE(s."status" = 'active' AND s."currentEnd" > now(), false) AS active,
        y."status" AS listed, COALESCE(s."userId", t."userId", i."userId", e."userId", w."userId") AS "userId"
      FROM jsonb_to_recordset(${list}::jsonb) AS p(id text, o text)
      LEFT JOIN "Subscription" s ON s."razorpaySubscriptionId" = p.o
      LEFT JOIN "TrialPass" t ON t."orderId" = p.o AND t."paymentId" = p.id
      LEFT JOIN "Invoice" i ON i."orderId" = p.o AND i."paymentId" = p.id
      LEFT JOIN "PlayEvent" e ON e."sourceId" = 'pay:' || p.id
      LEFT JOIN "WaitlistEntry" w ON w."paymentId" = p.id AND w."status" <> 'failed'
      LEFT JOIN "Payment" y ON y."id" = p.id`);
    return new Map(rows.map((r) => [r.id, r]));
  }

  /** Is our webhook there and switched on, with everything we listen to? Razorpay switches one off that fails for a day. */
  private async webhook(open: Difference[]) {
    const url = this.config.get<string>('RAZORPAY_WEBHOOK_URL')?.trim();
    if (!url) return;
    const hook = (await this.razorpay.webhooks()).find((w) => w.url === url);
    const on = hook && (Array.isArray(hook.events) ? hook.events : Object.entries(hook.events ?? {}).filter(([, v]) => v).map(([k]) => k));
    const missing = on ? RZ_EVENTS.filter((e) => !on.includes(e)) : [];
    if (!hook) open.push({ kind: 'webhook_missing' });
    else if (!hook.active) open.push({ kind: 'webhook_off' });
    else if (missing.length) open.push({ kind: 'webhook_events_missing', note: missing.join(', ') });
  }
}
