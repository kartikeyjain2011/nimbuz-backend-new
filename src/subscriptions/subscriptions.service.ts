import { BadRequestException, ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PlanId, Prisma, Subscription } from '@prisma/client';
import { ActivityLog, type NewActivity } from '../activity/activity-log.service';
import { ClerkService } from '../auth/auth';
import { isAdmin } from '../common/admin.guard';
import { ACTIVE_PLANS, activePlan, FOUNDING_LIMIT, GST_RATE, isActivePlan, PLANS, price, tier, type Months } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { WaitlistService } from '../waitlist/waitlist.service';
import { MetricsService } from '../metrics/metrics.service';
import { RedisService } from '../redis/redis.service';
import { TrialService } from './trial.service';
import { PurchaseMailService } from './purchase-mail.service';
import { RazorpayService, type RzOrder, type RzPayment, type RzSubscription } from './razorpay.service';

const PRICING_CACHE_KEY = 'nimbus:pricing';

/** One-time plans give this many days of access from the payment date. */
const ACCESS_DAYS = 365;
/** Rows created from a one-time Razorpay Order (vs a legacy auto-renewing subscription). */
export const isOrder = (id: string) => id.startsWith('order_');

const toDate = (unix?: number | null) => (unix ? new Date(unix * 1000) : null);

@Injectable()
export class SubscriptionsService {
  private readonly log = new Logger(SubscriptionsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly razorpay: RazorpayService,
    private readonly users: UsersService,
    private readonly clerk: ClerkService,
    private readonly waitlist: WaitlistService,
    private readonly mails: PurchaseMailService,
    private readonly metrics: MetricsService,
    private readonly redis: RedisService,
    private readonly trial: TrialService,
    private readonly events: ActivityLog,
  ) {}

  /** Mirror to Clerk publicMetadata so the website can gate play without calling the API. */
  private async mirror(userId: string, sub: Subscription | null) {
    const subscription = sub && {
      subscriptionId: sub.razorpaySubscriptionId,
      plan: sub.plan,
      months: sub.months,
      status: sub.status,
      currentEnd: sub.currentEnd ? Math.floor(sub.currentEnd.getTime() / 1000) : undefined,
      pendingPlan: sub.pendingPlan ?? undefined,
      cancelAtEnd: sub.cancelAtEnd,
    };
    await this.clerk.client.users.updateUserMetadata(userId, { publicMetadata: { subscription } }).catch((e) => this.log.warn(`Clerk mirror failed: ${e.message}`));
  }

  private async save(userId: string, data: Omit<Prisma.SubscriptionUncheckedCreateInput, 'userId'>, events: NewActivity[] = []) {
    const sub = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.subscription.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await this.events.add(tx, events);
      return saved;
    });
    await this.mirror(userId, sub);
    return sub;
  }

  current(userId: string) {
    return this.prisma.subscription.findUnique({ where: { userId } });
  }

  /** Plan the user has paid for right now. Re-checks Razorpay when our copy doesn't grant play (renewal may have gone through).
   *  Admins check everything, so they play as Performance without buying it; nothing is stored or charged for that. */
  async plan(userId: string): Promise<PlanId | null> {
    const own = activePlan(await this.current(userId));
    if (isAdmin(userId)) return own && tier(own) >= tier('performance') ? own : 'performance';
    if (own) return own;
    return activePlan(await this.sync(userId).catch(() => null));
  }

  /**
   * Pull the latest state from Razorpay into our DB (and the Clerk mirror). Also imports a subscription
   * that only exists on the Clerk user (bought through the website before the backend handled checkout).
   */
  async sync(userId: string) {
    const sub = await this.current(userId);
    if (sub && isOrder(sub.razorpaySubscriptionId)) return sub; // one-time purchase: nothing changes on Razorpay's side
    if (!sub) {
      const user = await this.clerk.client.users.getUser(userId);
      const id = (user.publicMetadata.subscription as { subscriptionId?: string } | undefined)?.subscriptionId;
      if (!id) return null;
      const remote = await this.razorpay.fetch(id);
      if (remote.notes?.userId !== userId) return null;
      await this.users.ensure(userId);
      return this.activate(userId, remote);
    }
    const remote = await this.razorpay.fetch(sub.razorpaySubscriptionId);
    let { plan, pendingPlan } = sub;
    if (pendingPlan && isActivePlan(pendingPlan) && remote.plan_id === (await this.razorpay.planId(pendingPlan, false))) {
      plan = pendingPlan;
      pendingPlan = null;
    }
    const currentEnd = toDate(remote.current_end) ?? sub.currentEnd;
    if (remote.status === sub.status && plan === sub.plan && currentEnd?.getTime() === sub.currentEnd?.getTime()) return sub;
    return this.save(userId, { ...sub, plan, pendingPlan, status: remote.status, currentStart: toDate(remote.current_start) ?? sub.currentStart, currentEnd });
  }

  /**
   * Founding spots left (first FOUNDING_LIMIT paid subscriptions across both plans) and current prices.
   * Every page view asks for this, so it's cached in Redis for 30s and dropped whenever a purchase is activated.
   */
  pricing() {
    return this.redis.cached(PRICING_CACHE_KEY, 30, () => this.computePricing());
  }

  private async computePricing() {
    const taken = await this.prisma.subscription.count({ where: { founding: true, status: { notIn: ['created', 'authenticated'] } } });
    const remaining = Math.max(0, FOUNDING_LIMIT - taken);
    const founding = remaining > 0;
    return {
      billing: 'yearly' as const,
      gstRate: GST_RATE,
      founding: { active: founding, limit: FOUNDING_LIMIT, remaining },
      plans: ACTIVE_PLANS.map((id) => ({ id, name: PLANS[id].name, price: price(id, founding), founding: price(id, true), regular: price(id, false) })),
    };
  }

  /**
   * One-time purchase: a single Razorpay Order for one year of access — no mandate, no auto-renewal.
   * Upgrading Standard → Performance charges only the price difference and keeps the same end date.
   */
  async checkout(userId: string, plan: PlanId, waitlist = false) {
    if (!isActivePlan(plan)) throw new BadRequestException('That plan is no longer available — choose Standard or Performance');
    const user = await this.users.ensure(userId);
    const sub = await this.current(userId);
    const currentPlan = activePlan(sub);
    if (currentPlan && isActivePlan(currentPlan) && tier(plan) <= tier(currentPlan)) {
      throw new BadRequestException(`You already have ${PLANS[currentPlan].name} until ${sub?.currentEnd?.toLocaleDateString('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }) ?? 'the end of your year'}`);
    }

    const upgradeFrom = currentPlan && isActivePlan(currentPlan) && sub && isOrder(sub.razorpaySubscriptionId) ? currentPlan : null;
    const { founding: f } = await this.pricing();
    const founding = upgradeFrom ? sub!.founding : f.active;
    const full = price(plan, founding);
    const amount = upgradeFrom ? Math.max(1, full.total - price(upgradeFrom, founding).total) : full.total;

    const order = await this.razorpay.createOrder(amount, `nb_${Date.now().toString(36)}`, {
      userId,
      plan,
      months: String(12),
      kind: upgradeFrom ? 'upgrade' : 'purchase',
      ...(upgradeFrom && { upgradeFrom }),
      ...(founding && { founding: '1' }),
      ...(waitlist && { waitlist: '1' }),
    });
    return {
      orderId: order.id,
      amount: order.amount, // paise
      currency: order.currency,
      key: this.razorpay.keyId,
      prefill: { name: user.name ?? undefined, email: user.email ?? undefined },
      price: full,
      chargeTotal: amount,
      upgradeFrom,
      founding,
    };
  }

  /** Browser checkout succeeded: verify the signature, make sure the money was captured, then grant the year. */
  async verifyOrder(userId: string, orderId: string, paymentId: string, signature: string) {
    if (!this.razorpay.verifyOrderSignature(orderId, paymentId, signature)) {
      await this.events.suspicious({ type: 'tamper.bad_signature', userId, reason: 'checkout' }, userId);
      throw new BadRequestException('Payment verification failed');
    }
    // from here on the customer has paid: if Razorpay can't confirm it now, they must not think it failed and pay again
    const [order, paid] = await Promise.all([this.razorpay.fetchOrder(orderId), this.razorpay.payment(paymentId)]).catch(() => {
      void this.recheckOrder(userId, orderId, paymentId);
      throw new ServiceUnavailableException({ code: 'PAYMENT_CONFIRMING', message: "Your payment went through, but it isn't confirmed yet. Please don't pay again: we'll activate it and email you as soon as it is." });
    });
    if (order.notes?.userId !== userId) throw new ForbiddenException('This payment does not belong to this account');
    let payment = paid;
    if ((payment as RzPayment).order_id && (payment as RzPayment).order_id !== orderId) throw new BadRequestException('Payment does not match the order');
    if (payment.status === 'authorized') payment = await this.razorpay.capture(paymentId, payment.amount).catch(() => payment);
    for (let i = 0; i < 5 && payment.status !== 'captured'; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      payment = await this.razorpay.payment(paymentId).catch(() => payment);
    }
    if (payment.status !== 'captured') {
      // don't depend on the webhook alone: keep checking in the background and activate + email once captured
      void this.recheckOrder(userId, orderId, paymentId);
      throw new BadRequestException("Your bank hasn't confirmed the payment yet — we'll activate your plan and email you as soon as it does");
    }
    const result = await this.activateOrder(userId, order, paymentId);
    return result;
  }

  /** Poll a payment that wasn't captured at checkout time (UPI / net-banking can take minutes). */
  private async recheckOrder(userId: string, orderId: string, paymentId: string) {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 30_000));
      try {
        const p = await this.razorpay.payment(paymentId);
        if (p.status === 'failed') return;
        if (p.status === 'authorized') await this.razorpay.capture(paymentId, p.amount).catch(() => {});
        const order = await this.razorpay.fetchOrder(orderId);
        if (order.notes?.userId !== userId) return this.log.error(`order ${orderId} doesn't belong to ${userId}`);
        if (p.status === 'captured' || order.status === 'paid') {
          await this.activateOrder(userId, order, paymentId);
          this.log.log(`order ${orderId} confirmed after checkout — plan activated, receipt sent`);
          return;
        }
      } catch (e) {
        this.log.warn(`recheck ${orderId}: ${(e as Error).message}`);
      }
    }
    this.log.warn(`order ${orderId}: payment ${paymentId} still not captured after 15 minutes`);
  }

  /** Grant (or extend, for upgrades) one year of access for a paid order. Safe to call twice (browser + webhook). */
  private async activateOrder(userId: string, order: RzOrder, paymentId: string) {
    if (order.notes?.kind === 'trial') return this.trial.activate(userId, order, paymentId); // ₹99 trial pass, not a plan
    await this.users.ensure(userId);
    const notes = order.notes ?? {};
    const plan = notes.plan as PlanId;
    const founding = notes.founding === '1';
    const previous = await this.current(userId);

    let sub = previous;
    if (previous?.razorpaySubscriptionId !== order.id) {
      // an old auto-renewing subscription must never charge again once a one-time plan is bought
      if (previous && !isOrder(previous.razorpaySubscriptionId)) await this.razorpay.cancel(previous.razorpaySubscriptionId, false).catch(() => {});
      const upgrade = notes.kind === 'upgrade' && previous?.currentEnd && previous.currentEnd > new Date();
      const now = new Date();
      const currentEnd = upgrade ? previous.currentEnd : new Date(now.getTime() + ACCESS_DAYS * 86_400_000);
      const paid = { type: upgrade ? 'subscription.upgraded' : previous?.currentEnd ? 'subscription.renewed' : 'subscription.charged', paymentId, plan, currentEnd, amountPaise: order.amount_paid || order.amount } as const;
      sub = await this.save(
        userId,
        {
          razorpaySubscriptionId: order.id,
          plan,
          months: 12,
          status: 'active',
          currentStart: upgrade ? previous.currentStart : now,
          currentEnd,
          pendingPlan: null,
          cancelAtEnd: true, // one-time: nothing renews
          founding: upgrade ? previous.founding : founding,
        },
        [await this.paid(userId, paid)],
      );
      this.metrics.payments.inc({ outcome: 'charged', plan });
      await this.redis.del(PRICING_CACHE_KEY); // a founding spot may just have been used
      // an upgrade keeps the same waitlist spot, now on the higher plan
      if (upgrade) await this.prisma.waitlistEntry.updateMany({ where: { userId, status: { in: ['reserved', 'approved'] } }, data: { plan } });
      this.log.log(`one-time ${notes.kind ?? 'purchase'} ${order.id}: ${plan} for ${userId} until ${sub.currentEnd?.toISOString()}`);
    }

    // receipt (with the GST invoice PDF) first: it claims the receipt key, so the waitlist only adds its confirmation
    await this.mails
      .receipt(userId, this.mailSub(sub!), paymentId, true, { kind: notes.kind === 'upgrade' ? 'upgrade' : 'purchase' })
      .catch((e) => this.log.error(`receipt mail for ${order.id}: ${(e as Error).message}`));
    const asRemote = { id: order.id, plan_id: '', status: 'active', notes } as RzSubscription;
    const waitlist = notes.waitlist === '1' ? await this.waitlist.reserve(userId, asRemote, paymentId) : null;
    return { ...sub!, waitlist };
  }

  /** Legacy: auto-renewing Razorpay subscriptions bought before plans became one-time. */
  async verify(userId: string, paymentId: string, subscriptionId: string, signature: string) {
    if (!this.razorpay.verifyCheckout(paymentId, subscriptionId, signature)) throw new BadRequestException('Payment verification failed');
    let remote = await this.razorpay.fetch(subscriptionId);
    if (remote.notes?.userId !== userId) throw new ForbiddenException('Subscription does not belong to this account');
    // Checkout succeeds on mandate authorisation; the first charge lands a few seconds later and flips it to "active"
    for (let i = 0; i < 8 && remote.status !== 'active'; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      remote = await this.razorpay.fetch(subscriptionId);
    }
    await this.users.ensure(userId);
    const sub = await this.activate(userId, remote);
    this.metrics.payments.inc({ outcome: remote.status === 'active' ? 'charged' : 'pending', plan: sub.plan });
    // not "active" yet = charge still processing; the subscription.charged / payment.failed webhook finishes the waitlist
    const waitlist = remote.notes?.waitlist === '1' && remote.status === 'active' ? await this.waitlist.reserve(userId, remote, paymentId) : null;
    if (remote.status === 'active') await this.mails.receipt(userId, this.mailSub(sub), paymentId, true).catch((e) => this.log.warn(`receipt mail: ${(e as Error).message}`));
    return { ...sub, waitlist };
  }

  /** Checkout reported a failed payment (the webhook may never come for a first attempt that was abandoned). */
  async reportFailed(userId: string, dto: { reason: string; plan: PlanId; months: number; subscriptionId?: string; orderId?: string; paymentId?: string }) {
    if (dto.orderId) {
      const order = await this.razorpay.fetchOrder(dto.orderId).catch(() => null);
      if (order?.notes?.userId !== userId) throw new ForbiddenException('This payment does not belong to this account');
      if (order.status === 'paid') return { ok: true, charged: true };
      dto = { ...dto, subscriptionId: dto.orderId };
    } else if (dto.subscriptionId) {
      const remote = await this.razorpay.fetch(dto.subscriptionId).catch(() => null);
      if (remote?.notes?.userId !== userId) throw new ForbiddenException('Subscription does not belong to this account');
      if (remote.status === 'active') return { ok: true, charged: true };
    }
    this.metrics.payments.inc({ outcome: 'failed', plan: dto.plan });
    await this.notPaid(userId, dto.plan, dto.reason, dto.paymentId ?? dto.subscriptionId);
    await this.mails.failed(userId, dto);
    return { ok: true, charged: false };
  }

  private mailSub = (s: { razorpaySubscriptionId: string; plan: PlanId; months: number; currentEnd: Date | null }) => ({ id: s.razorpaySubscriptionId, plan: s.plan, months: s.months, currentEnd: s.currentEnd });

  /** Store a freshly paid subscription and cancel whatever it replaces. */
  private async activate(userId: string, remote: RzSubscription) {
    const plan = remote.notes?.plan as PlanId;
    const months = Number(remote.notes?.months) as Months;
    const founding = remote.notes?.founding === '1';
    const previous = await this.current(userId);
    if (previous && previous.razorpaySubscriptionId !== remote.id) {
      await this.razorpay.cancel(previous.razorpaySubscriptionId, false).catch(() => {});
    }
    // founding price is for the first year only: once charged, schedule the renewal at the regular price
    if (founding && remote.status === 'active' && !remote.has_scheduled_changes && isActivePlan(plan)) {
      await this.razorpay
        .changePlan(remote.id, plan, false)
        .catch((e) => this.log.error(`founding ${remote.id}: couldn't schedule regular-price renewal: ${(e as Error).message}`));
    }
    return this.save(userId, {
      razorpaySubscriptionId: remote.id,
      plan,
      months,
      status: remote.status,
      currentStart: toDate(remote.current_start),
      currentEnd: toDate(remote.current_end),
      pendingPlan: null,
      cancelAtEnd: false,
      founding,
    });
  }

  async downgrade(userId: string, plan: PlanId) {
    const sub = await this.current(userId);
    if (sub && isOrder(sub.razorpaySubscriptionId)) throw new BadRequestException("One-time plans don't renew, so there's nothing to downgrade — your plan simply ends on its end date");
    const current = activePlan(sub);
    if (!sub || !current) throw new BadRequestException('No active subscription');
    if (!isActivePlan(plan) || tier(plan) >= tier(current)) throw new BadRequestException('Pick a lower plan to downgrade');
    const remote = await this.razorpay.changePlan(sub.razorpaySubscriptionId, plan, false);
    const saved = await this.save(userId, { ...sub, pendingPlan: plan, cancelAtEnd: false, status: remote.status, currentEnd: toDate(remote.current_end) ?? sub.currentEnd });
    await this.mails.downgradeScheduled(userId, this.mailSub(saved), plan).catch(() => {});
    return saved;
  }

  async cancel(userId: string) {
    const sub = await this.current(userId);
    if (!sub) throw new BadRequestException('No subscription to cancel');
    if (isOrder(sub.razorpaySubscriptionId)) throw new BadRequestException("One-time plans don't renew, so there's nothing to cancel. For a refund, see our Cancellation & Refund Policy");
    const remote = await this.razorpay.cancel(sub.razorpaySubscriptionId, true);
    const saved = await this.save(userId, { ...sub, cancelAtEnd: true, pendingPlan: null, status: remote.status, currentEnd: toDate(remote.current_end) ?? sub.currentEnd });
    await this.mails.cancelled(userId, this.mailSub(saved)).catch(() => {});
    return saved;
  }

  /** Razorpay webhooks: subscription.* lifecycle + payment.captured / failed. Idempotent by event id. */
  async handleWebhook(eventId: string, body: { event: string; payload: Record<string, { entity: Record<string, unknown> }> }) {
    try {
      await this.prisma.webhookEvent.create({ data: { id: eventId, event: body.event, payload: body as unknown as Prisma.InputJsonValue } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        this.metrics.webhooks.inc({ event: body.event, result: 'duplicate' });
        return { duplicate: true };
      }
      throw e;
    }
    try {
      const result = await this.applyWebhook(body);
      this.metrics.webhooks.inc({ event: body.event, result: 'ok' });
      return result;
    } catch (e) {
      this.metrics.webhooks.inc({ event: body.event, result: 'error' });
      // forget the event so Razorpay's retry gets processed instead of being skipped as a duplicate
      await this.prisma.webhookEvent.delete({ where: { id: eventId } }).catch(() => {});
      throw e;
    }
  }

  private async applyWebhook(body: { event: string; payload: Record<string, { entity: Record<string, unknown> }> }) {
    // one-time purchases: order.paid grants the year (if the browser didn't already), payment.failed mails the customer
    const orderPayment = body.payload.payment?.entity as RzPayment | undefined;
    const orderEntity = body.payload.order?.entity as RzOrder | undefined;
    const orderId = orderEntity?.id ?? orderPayment?.order_id;
    if (orderId && !body.payload.subscription) {
      const order = orderEntity ?? (await this.razorpay.fetchOrder(orderId));
      const userId = order.notes?.userId;
      if (!userId) return { ok: true, ignored: 'order without userId' };
      if (orderPayment) {
        await this.users.ensure(userId).catch(() => {});
        await this.prisma.payment.upsert({
          where: { id: orderPayment.id },
          create: { id: orderPayment.id, userId, razorpaySubscriptionId: order.id, amount: orderPayment.amount, currency: orderPayment.currency, status: orderPayment.status, method: orderPayment.method },
          update: { status: orderPayment.status },
        });
      }
      if ((body.event === 'order.paid' || body.event === 'payment.captured') && orderPayment?.status === 'captured') {
        await this.activateOrder(userId, order, orderPayment.id);
      } else if (body.event === 'payment.failed' && orderPayment) {
        const reason = orderPayment.error_description ?? 'Payment failed';
        const plan = order.notes?.plan as PlanId;
        if (order.notes?.waitlist === '1') await this.waitlist.fail(userId, { reason, plan, months: 12, subscriptionId: order.id, paymentId: orderPayment.id });
        await this.notPaid(userId, plan, reason, orderPayment.id);
        await this.mails.failed(userId, { plan, months: 12, reason, subscriptionId: order.id, paymentId: orderPayment.id });
      }
      return { ok: true };
    }

    const remote = body.payload.subscription?.entity as RzSubscription | undefined;
    if (remote?.notes?.userId) {
      const userId = remote.notes.userId;
      await this.users.ensure(userId).catch(() => {});
      const sub = await this.current(userId);

      if (body.event === 'subscription.activated' && sub?.razorpaySubscriptionId !== remote.id) {
        await this.activate(userId, remote);
      } else if (sub && sub.razorpaySubscriptionId === remote.id) {
        let plan = sub.plan;
        let pendingPlan = sub.pendingPlan;
        if (pendingPlan && isActivePlan(pendingPlan) && remote.plan_id === (await this.razorpay.planId(pendingPlan, false))) {
          plan = pendingPlan;
          pendingPlan = null;
        }
        // first charge landed after checkout returned: schedule the founding member's year-2 regular price now
        if (sub.founding && remote.status === 'active' && (remote.paid_count ?? 0) <= 1 && !remote.has_scheduled_changes && isActivePlan(plan)) {
          await this.razorpay.changePlan(remote.id, plan, false).catch((e) => this.log.error(`founding ${remote.id}: couldn't schedule regular-price renewal: ${(e as Error).message}`));
        }
        await this.save(userId, { ...sub, plan, pendingPlan, status: remote.status, currentStart: toDate(remote.current_start) ?? sub.currentStart, currentEnd: toDate(remote.current_end) ?? sub.currentEnd });
      }
    }

    const payment = body.payload.payment?.entity as { id: string; amount: number; currency: string; status: string; method?: string; notes?: Record<string, string> } | undefined;
    const payer = remote?.notes?.userId ?? payment?.notes?.userId;
    if (payment && payer) {
      await this.prisma.payment.upsert({
        where: { id: payment.id },
        create: { id: payment.id, userId: payer, razorpaySubscriptionId: remote?.id, amount: payment.amount, currency: payment.currency, status: payment.status, method: payment.method },
        update: { status: payment.status },
      });
    }

    // waitlist: finish reservations the browser couldn't (tab closed, charge landed after checkout returned)
    if (remote?.notes?.waitlist === '1' && remote.notes.userId) {
      const userId = remote.notes.userId;
      const charged = ['subscription.activated', 'subscription.charged'].includes(body.event) && remote.status === 'active';
      if (charged) await this.waitlist.reserve(userId, remote, payment?.status === 'captured' ? payment.id : undefined);
      else if (body.event === 'payment.failed' || body.event === 'subscription.halted') {
        const reason = (payment as { error_description?: string } | undefined)?.error_description ?? (body.event === 'subscription.halted' ? 'The charge was declined' : 'Payment failed');
        await this.waitlist.fail(userId, { reason, plan: remote.notes.plan as PlanId, months: Number(remote.notes.months), subscriptionId: remote.id, paymentId: payment?.id });
      }
    }

    // purchase mails (after the waitlist block: they share keys, so a waitlist purchase isn't mailed twice)
    if (remote?.notes?.userId) {
      const userId = remote.notes.userId;
      const latest = await this.current(userId);
      const mailSub = latest && latest.razorpaySubscriptionId === remote.id ? this.mailSub(latest) : { id: remote.id, plan: remote.notes.plan as PlanId, months: Number(remote.notes.months), currentEnd: toDate(remote.current_end) };
      const renewal = (remote.paid_count ?? 0) > 1;
      if (body.event === 'subscription.charged' && payment?.status === 'captured') {
        await this.mails.receipt(userId, mailSub, payment.id, !renewal);
        await this.events.record([await this.paid(userId, { type: renewal ? 'subscription.renewed' : 'subscription.charged', paymentId: payment.id, plan: mailSub.plan, currentEnd: mailSub.currentEnd, amountPaise: payment.amount })]);
      } else if (body.event === 'payment.failed') {
        const reason = (payment as { error_description?: string } | undefined)?.error_description ?? 'Payment failed';
        await this.notPaid(userId, mailSub.plan, reason, payment?.id ?? remote.id);
        await this.mails.failed(userId, { plan: mailSub.plan, months: mailSub.months, reason, subscriptionId: remote.id, paymentId: payment?.id, renewal: (remote.paid_count ?? 0) > 0 });
      } else if (body.event === 'subscription.halted') await this.mails.halted(userId, mailSub);
    }
    return { ok: true };
  }

  /** A captured payment for the log. The payment's id keeps the browser and the webhook from writing it twice. */
  private async paid(userId: string, p: { type: 'subscription.charged' | 'subscription.renewed' | 'subscription.upgraded'; paymentId: string; plan: PlanId; currentEnd: Date | null; amountPaise: number }): Promise<NewActivity> {
    const month = await this.prisma.monthlyUsage.findFirst({ where: { userId, periodEnd: { gt: new Date() } } });
    return {
      type: p.type,
      userId,
      sourceId: `pay:${p.paymentId}`,
      data: { plan: p.plan, amountPaise: p.amountPaise, paidUntil: p.currentEnd?.toISOString() ?? null, usedSecondsThisMonth: month?.usedSeconds ?? 0 },
    };
  }

  /** A payment that didn't go through, once per attempt. Razorpay's reason is a plain sentence without card details. */
  private notPaid(userId: string, plan: PlanId, reason: string, id: string | undefined) {
    return this.events.record([{ type: 'payment.failed', userId, reason: reason.slice(0, 200), sourceId: id ? `not-paid:${id}` : null, data: { plan } }]);
  }

  payments(userId: string) {
    return this.prisma.payment.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
