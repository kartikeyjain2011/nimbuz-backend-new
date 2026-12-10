import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PlanId, Prisma, Subscription } from '@prisma/client';
import { ClerkService } from '../auth/auth';
import { activePlan, isMonths, tier, type Months } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { WaitlistService } from '../waitlist/waitlist.service';
import { MetricsService } from '../metrics/metrics.service';
import { PurchaseMailService } from './purchase-mail.service';
import { RazorpayService, type RzSubscription } from './razorpay.service';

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

  private async save(userId: string, data: Omit<Prisma.SubscriptionUncheckedCreateInput, 'userId'>) {
    const sub = await this.prisma.subscription.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    await this.mirror(userId, sub);
    return sub;
  }

  current(userId: string) {
    return this.prisma.subscription.findUnique({ where: { userId } });
  }

  /** Plan the user has paid for right now. Re-checks Razorpay when our copy doesn't grant play (renewal may have gone through). */
  async plan(userId: string): Promise<PlanId | null> {
    const own = activePlan(await this.current(userId));
    if (own) return own;
    return activePlan(await this.sync(userId).catch(() => null));
  }

  /**
   * Pull the latest state from Razorpay into our DB (and the Clerk mirror). Also imports a subscription
   * that only exists on the Clerk user (bought through the website before the backend handled checkout).
   */
  async sync(userId: string) {
    const sub = await this.current(userId);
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
    if (pendingPlan && remote.plan_id === (await this.razorpay.planId(pendingPlan, sub.months as Months))) {
      plan = pendingPlan;
      pendingPlan = null;
    }
    const currentEnd = toDate(remote.current_end) ?? sub.currentEnd;
    if (remote.status === sub.status && plan === sub.plan && currentEnd?.getTime() === sub.currentEnd?.getTime()) return sub;
    return this.save(userId, { ...sub, plan, pendingPlan, status: remote.status, currentStart: toDate(remote.current_start) ?? sub.currentStart, currentEnd });
  }

  async checkout(userId: string, plan: PlanId, months: number, waitlist = false) {
    if (!isMonths(months)) throw new BadRequestException('months must be 1, 3, 6 or 12');
    const user = await this.users.ensure(userId);
    const current = await this.plan(userId);
    if (current && tier(plan) <= tier(current)) throw new BadRequestException('Use downgrade for a lower or equal plan');
    const sub = await this.razorpay.create(plan, months, userId, waitlist);
    return { subscriptionId: sub.id, key: this.razorpay.keyId, prefill: { name: user.name ?? undefined, email: user.email ?? undefined } };
  }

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
  async reportFailed(userId: string, dto: { reason: string; plan: PlanId; months: number; subscriptionId?: string; paymentId?: string }) {
    if (dto.subscriptionId) {
      const remote = await this.razorpay.fetch(dto.subscriptionId).catch(() => null);
      if (remote?.notes?.userId !== userId) throw new ForbiddenException('Subscription does not belong to this account');
      if (remote.status === 'active') return { ok: true, charged: true };
    }
    this.metrics.payments.inc({ outcome: 'failed', plan: dto.plan });
    await this.mails.failed(userId, dto);
    return { ok: true, charged: false };
  }

  private mailSub = (s: { razorpaySubscriptionId: string; plan: PlanId; months: number; currentEnd: Date | null }) => ({ id: s.razorpaySubscriptionId, plan: s.plan, months: s.months, currentEnd: s.currentEnd });

  /** Store a freshly paid subscription and cancel whatever it replaces. */
  private async activate(userId: string, remote: RzSubscription) {
    const plan = remote.notes?.plan as PlanId;
    const months = Number(remote.notes?.months) as Months;
    const previous = await this.current(userId);
    if (previous && previous.razorpaySubscriptionId !== remote.id) {
      await this.razorpay.cancel(previous.razorpaySubscriptionId, false).catch(() => {});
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
    });
  }

  async downgrade(userId: string, plan: PlanId) {
    const sub = await this.current(userId);
    const current = activePlan(sub);
    if (!sub || !current) throw new BadRequestException('No active subscription');
    if (tier(plan) >= tier(current)) throw new BadRequestException('Pick a lower plan to downgrade');
    const remote = await this.razorpay.changePlan(sub.razorpaySubscriptionId, plan, sub.months as Months);
    const saved = await this.save(userId, { ...sub, pendingPlan: plan, cancelAtEnd: false, status: remote.status, currentEnd: toDate(remote.current_end) ?? sub.currentEnd });
    await this.mails.downgradeScheduled(userId, this.mailSub(saved), plan).catch(() => {});
    return saved;
  }

  async cancel(userId: string) {
    const sub = await this.current(userId);
    if (!sub) throw new BadRequestException('No subscription to cancel');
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
        if (pendingPlan && remote.plan_id === (await this.razorpay.planId(pendingPlan, sub.months as Months))) {
          plan = pendingPlan;
          pendingPlan = null;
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
      if (body.event === 'subscription.charged' && payment?.status === 'captured') await this.mails.receipt(userId, mailSub, payment.id, !renewal);
      else if (body.event === 'payment.failed') {
        const reason = (payment as { error_description?: string } | undefined)?.error_description ?? 'Payment failed';
        await this.mails.failed(userId, { plan: mailSub.plan, months: mailSub.months, reason, subscriptionId: remote.id, paymentId: payment?.id, renewal: (remote.paid_count ?? 0) > 0 });
      } else if (body.event === 'subscription.halted') await this.mails.halted(userId, mailSub);
    }
    return { ok: true };
  }

  payments(userId: string) {
    return this.prisma.payment.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
