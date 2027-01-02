import { BadRequestException, ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PlanId, Prisma, Subscription } from '@prisma/client';
import { ActivityLog, type NewActivity } from '../activity/activity-log.service';
import { ClerkService } from '../auth/auth';
import { isAdmin } from '../common/admin.guard';
import { ACTIVE_PLANS, activePlan, FOUNDING_LIMIT, GST_RATE, isActivePlan, PLANS, price, tier, type Months } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { type Letter } from '../outside/inbox.service';
import { tail } from '../outside/service-checks';
import { within } from '../outside/within';
import { planMark } from '../users/marks';
import { refuseBlocked } from '../users/blocked';
import { AccountGone, UsersService } from '../users/users.service';
import { WaitlistService } from '../waitlist/waitlist.service';
import { MetricsService } from '../metrics/metrics.service';
import { RedisService } from '../redis/redis.service';
import { TrialService } from './trial.service';
import { PurchaseMailService } from './purchase-mail.service';
import { NotAtRazorpay, RazorpayService, type RzMessage, type RzOrder, type RzPayment, type RzSubscription } from './razorpay.service';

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

  /** Copy to Clerk's publicMetadata, where the website looks. If Clerk doesn't answer, ClerkMessages.compare makes up for it. */
  private async mirror(userId: string, sub: Subscription) {
    await within(8_000, this.clerk.client.users.updateUserMetadata(userId, { publicMetadata: { subscription: planMark(sub) } }), 'no answer from Clerk').catch((e) => this.log.warn(`Clerk mirror failed: ${(e as Error).message}`));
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
   * Every page view asks for this, so it's cached in Redis for 30s and dropped whenever a purchase is activated. Only to show:
   * checkout() works it out again.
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
    refuseBlocked(user);
    const sub = await this.current(userId);
    const currentPlan = activePlan(sub);
    if (currentPlan && isActivePlan(currentPlan) && tier(plan) <= tier(currentPlan)) {
      throw new BadRequestException(`You already have ${PLANS[currentPlan].name} until ${sub?.currentEnd?.toLocaleDateString('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }) ?? 'the end of your year'}`);
    }

    const upgradeFrom = currentPlan && isActivePlan(currentPlan) && sub && isOrder(sub.razorpaySubscriptionId) ? currentPlan : null;
    // what somebody pays is never read from the cache
    const { founding: f } = await this.computePricing();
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
    const later = (e: Error) => {
      this.log.error(`${orderId} is paid, but couldn't be booked yet: ${e.message}`);
      void this.recheckOrder(userId, orderId, paymentId);
      return new ServiceUnavailableException({ code: 'PAYMENT_CONFIRMING', message: "Your payment went through, but it isn't confirmed yet. Please don't pay again: we'll activate it and email you as soon as it is." });
    };
    const [order, paid] = await Promise.all([this.razorpay.fetchOrder(orderId), this.razorpay.payment(paymentId)]).catch((e: Error) => {
      throw later(e);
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
    const { result } = await this.activateOrder(userId, order, paymentId).catch((e: Error) => {
      throw later(e);
    });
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

  /**
   * Grant (or extend, for upgrades) one year of access for a paid order. The browser, Razorpay's messages and the regular
   * comparison can all come with the same payment, at the same time or much later: it counts once. What follows from it
   * (mails, the waitlist spot) is made up for when it is missing.
   */
  private async activateOrder(userId: string, order: RzOrder, paymentId: string): Promise<{ isNew: boolean; result: object; unfinished?: Error }> {
    if (order.notes?.kind === 'trial') {
      const { isNew, unfinished, ...result } = await this.trial.activate(userId, order, paymentId); // ₹99 trial pass, not a plan
      return { isNew, result, unfinished };
    }
    await this.users.ensure(userId);
    const notes = order.notes ?? {};
    const plan = notes.plan as PlanId;
    const used = await this.usedThisMonth(userId);

    const { sub, before, isNew } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`; // one after the other
      const before = await tx.subscription.findUnique({ where: { userId } });
      if (before?.razorpaySubscriptionId === order.id) return { sub: before, before, isNew: false };
      const upgrade = notes.kind === 'upgrade' && before?.currentEnd && before.currentEnd > new Date();
      const now = new Date();
      const currentEnd = upgrade ? before.currentEnd : new Date(now.getTime() + ACCESS_DAYS * 86_400_000);
      const type = upgrade ? 'subscription.upgraded' : before?.currentEnd ? 'subscription.renewed' : 'subscription.charged';
      // a payment is in the log once. If it is there already, something newer has taken this plan's place since: leave that alone
      const first = await this.events.add(tx, [this.paid(userId, { type, paymentId, plan, currentEnd, amountPaise: order.amount_paid || order.amount, usedSeconds: used })]);
      if (!first) return { sub: before, before, isNew: false };
      const data = {
        razorpaySubscriptionId: order.id,
        plan,
        months: 12,
        status: 'active',
        currentStart: upgrade ? before.currentStart : now,
        currentEnd,
        pendingPlan: null,
        cancelAtEnd: true, // one-time: nothing renews
        founding: upgrade ? before.founding : notes.founding === '1',
      };
      // an upgrade keeps the same waitlist spot, now on the higher plan
      if (upgrade) await tx.waitlistEntry.updateMany({ where: { userId, status: { in: ['reserved', 'approved'] } }, data: { plan } });
      return { sub: await tx.subscription.upsert({ where: { userId }, create: { userId, ...data }, update: data }), before, isNew: true };
    });
    if (isNew && sub) {
      // an old auto-renewing subscription must never charge again once a one-time plan is bought
      if (before && !isOrder(before.razorpaySubscriptionId)) await this.razorpay.cancel(before.razorpaySubscriptionId, false).catch((e) => this.log.error(`${before.razorpaySubscriptionId} still renews by itself: ${(e as Error).message}`));
      await this.mirror(userId, sub);
      this.metrics.payments.inc({ outcome: 'charged', plan });
      this.redis.del(PRICING_CACHE_KEY); // a founding spot may just have been used
      this.log.log(`one-time ${notes.kind ?? 'purchase'} ${order.id}: ${plan} for ${userId} until ${sub.currentEnd?.toISOString()}`);
    }
    if (!sub || sub.razorpaySubscriptionId !== order.id) return { isNew, result: { ...sub, waitlist: null } };

    try {
      // receipt (with the GST invoice PDF) first: it claims the receipt key, so the waitlist only adds its confirmation
      await this.mails.receipt(userId, this.mailSub(sub), paymentId, true, { kind: notes.kind === 'upgrade' ? 'upgrade' : 'purchase' });
      const asRemote = { id: order.id, plan_id: '', status: 'active', notes } as RzSubscription;
      const waitlist = notes.waitlist === '1' ? await this.waitlist.reserve(userId, asRemote, paymentId) : null;
      return { isNew, result: { ...sub, waitlist } };
    } catch (e) {
      // the plan is theirs; whoever asked decides whether somebody has to come back for the rest
      this.log.error(`${order.id} is booked, but not everything that follows: ${(e as Error).message}`);
      return { isNew, result: { ...sub, waitlist: null }, unfinished: e as Error };
    }
  }

  /**
   * Bring our books in line with what Razorpay says about an order right now. Called for every message about it and by the
   * regular comparison (PaymentsComparison), as often as they like. `failedId`: the payment a message said has failed.
   */
  async settle(orderId: string, failedId?: string): Promise<string> {
    const order = await this.razorpay.findOrder(orderId);
    if (!order) return 'an order Razorpay does not know: nothing done';
    const userId = order.notes?.userId, plan = order.notes?.plan as PlanId | undefined;
    if (!userId || !plan || !(plan in PLANS)) return 'an order that was not made here: nothing done';
    const { items } = await this.razorpay.orderPayments(order.id);
    const owner = await this.users.ensure(userId).then(() => userId, (e) => {
      if (e instanceof AccountGone) return null;
      throw e;
    });
    await this.listPayments(owner, order.id, items);

    let paid = items.find((p) => p.status === 'captured');
    // the bank said yes, but the money wasn't fetched (Razorpay normally does that by itself within a minute)
    const held = owner && !paid && items.find((p) => p.status === 'authorized' && Date.now() / 1000 - (p.created_at ?? 0) > 5 * 60);
    if (held) {
      const p = await this.razorpay.capture(held.id, held.amount);
      await this.listPayments(owner, order.id, [p]);
      if (p.status === 'captured') paid = p;
    }
    if (paid) {
      if (!owner) throw new Error(`${tail(paid.id)} is paid, but the account ${tail(userId)} is gone: give the money back at Razorpay`);
      const { isNew, unfinished } = await this.activateOrder(owner, order, paid.id);
      if (unfinished) throw unfinished;
      return isNew ? `paid: ${plan} given` : 'paid, was booked already';
    }

    const lost = items.find((p) => p.id === failedId && p.status === 'failed');
    if (!lost || !owner) return 'not paid: nothing to do';
    const reason = lost.error_description ?? 'Payment failed';
    await this.notPaid(owner, plan, reason, lost.id);
    // hours later nobody needs to be told any more
    if (Date.now() / 1000 - (lost.created_at ?? 0) > 6 * 3600) return 'payment failed long ago: noted';
    if (order.notes?.waitlist === '1') await this.waitlist.fail(owner, { reason, plan, months: 12, subscriptionId: order.id, paymentId: lost.id });
    await this.mails.failed(owner, { plan, months: 12, reason, subscriptionId: order.id, paymentId: lost.id });
    return 'payment failed: noted, mail queued';
  }

  /** The payments of an order as Razorpay has them. This is the customer's list of payments; it gives nobody a plan. */
  async listPayments(userId: string | null, orderId: string, payments: RzPayment[]) {
    if (userId && !(await this.prisma.user.count({ where: { id: userId } }))) userId = null; // the account is gone, the money still has to add up
    for (const p of payments) {
      const state = { status: p.status, method: p.method ?? null };
      await this.prisma.payment.upsert({
        where: { id: p.id },
        create: { id: p.id, userId, razorpaySubscriptionId: orderId, amount: p.amount, currency: p.currency, ...state, ...(p.created_at && { createdAt: new Date(p.created_at * 1000) }) },
        update: state,
      });
    }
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

  /** A message from Razorpay, already checked and written down (Inbox). It can be late, double or out of order: it only says where to look. */
  async message({ event, payload }: Pick<Letter, 'event' | 'payload'>): Promise<string> {
    const { subscription, payment, order } = payload as RzMessage;
    if (subscription?.id) return this.renewal(event, subscription.id, payment?.id);
    const orderId = order?.id ?? payment?.order_id;
    return orderId ? this.settle(orderId, event === 'payment.failed' ? payment?.id : undefined) : 'not about an order: nothing done';
  }

  /** Legacy: what happens to auto-renewing subscriptions (none has been sold since plans became one-time). */
  private async renewal(event: string, subscriptionId: string, paymentId?: string): Promise<string> {
    const remote = await this.razorpay.fetch(subscriptionId).catch((e) => {
      if (e instanceof NotAtRazorpay) return null;
      throw e;
    });
    const userId = remote?.notes?.userId;
    if (!remote || !userId) return 'a subscription that was not made here: nothing done';
    const payment: RzPayment | null = paymentId ? await this.razorpay.payment(paymentId) : null;
    await this.users.ensure(userId);
    const sub = await this.current(userId);

    if (event === 'subscription.activated' && sub?.razorpaySubscriptionId !== remote.id) {
      // never over a plan that was bought for good
      if (sub && isOrder(sub.razorpaySubscriptionId) && activePlan(sub)) return 'a one-time plan has taken its place: nothing done';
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
    if (payment) await this.listPayments(userId, remote.id, [payment]);

    // waitlist: finish reservations the browser couldn't (tab closed, charge landed after checkout returned)
    if (remote.notes?.waitlist === '1') {
      const charged = ['subscription.activated', 'subscription.charged'].includes(event) && remote.status === 'active';
      if (charged) await this.waitlist.reserve(userId, remote, payment?.status === 'captured' ? payment.id : undefined);
      else if (event === 'subscription.halted') await this.waitlist.fail(userId, { reason: 'The charge was declined', plan: remote.notes.plan as PlanId, months: Number(remote.notes.months), subscriptionId: remote.id, paymentId: payment?.id });
    }

    // purchase mails (after the waitlist block: they share keys, so a waitlist purchase isn't mailed twice)
    const latest = await this.current(userId);
    const mailSub = latest && latest.razorpaySubscriptionId === remote.id ? this.mailSub(latest) : { id: remote.id, plan: remote.notes!.plan as PlanId, months: Number(remote.notes!.months), currentEnd: toDate(remote.current_end) };
    if (event === 'subscription.charged' && payment?.status === 'captured') {
      const renewal = (remote.paid_count ?? 0) > 1;
      await this.mails.receipt(userId, mailSub, payment.id, !renewal);
      await this.events.record([this.paid(userId, { type: renewal ? 'subscription.renewed' : 'subscription.charged', paymentId: payment.id, plan: mailSub.plan, currentEnd: mailSub.currentEnd, amountPaise: payment.amount, usedSeconds: await this.usedThisMonth(userId) })]);
    } else if (event === 'subscription.halted') await this.mails.halted(userId, mailSub);
    return `subscription is ${remote.status} now`;
  }

  private async usedThisMonth(userId: string) {
    return (await this.prisma.monthlyUsage.findFirst({ where: { userId, periodEnd: { gt: new Date() } }, select: { usedSeconds: true } }))?.usedSeconds ?? 0;
  }

  /** A captured payment for the log. The payment's id keeps the browser, a message and the comparison from writing it twice. */
  private paid(userId: string, p: { type: 'subscription.charged' | 'subscription.renewed' | 'subscription.upgraded'; paymentId: string; plan: PlanId; currentEnd: Date | null; amountPaise: number; usedSeconds: number }): NewActivity {
    return {
      type: p.type,
      userId,
      sourceId: `pay:${p.paymentId}`,
      data: { plan: p.plan, amountPaise: p.amountPaise, paidUntil: p.currentEnd?.toISOString() ?? null, usedSecondsThisMonth: p.usedSeconds },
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
