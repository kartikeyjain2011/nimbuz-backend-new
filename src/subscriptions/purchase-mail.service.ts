import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlanId } from '@prisma/client';
import { current, PLANS, price } from '../common/plans';
import { inr, layout, MailService } from '../mail/mail.service';
import { UsersService } from '../users/users.service';
import { RazorpayService } from './razorpay.service';

const fmtDate = (d: Date) => d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
const fmtDay = (d: Date) => d.toLocaleDateString('en-IN', { dateStyle: 'long', timeZone: 'Asia/Kolkata' });
const cycle = (m: number) => `${m} month${m > 1 ? 's' : ''}`;

type Sub = { id: string; plan: PlanId; months: number; currentEnd?: Date | null };

/**
 * Plan purchase emails: receipt per charge (first payment + renewals), failed payment,
 * access paused (halted), cancellation and scheduled downgrade. Each is keyed so it's sent at most once.
 */
@Injectable()
export class PurchaseMailService {
  constructor(
    private readonly mail: MailService,
    private readonly users: UsersService,
    private readonly razorpay: RazorpayService,
    private readonly config: ConfigService,
  ) {}

  private get site() {
    return (this.config.get<string>('SITE_URL') ?? (this.config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000').split(',')[0]).trim().replace(/\/$/, '');
  }

  private async recipient(userId: string) {
    const user = await this.users.ensure(userId).catch(() => null);
    return user?.email ? { email: user.email, name: user.name?.split(' ')[0] ?? 'there' } : null;
  }

  /** A successful charge. `first` = the purchase itself (vs a renewal). */
  async receipt(userId: string, sub: Sub, paymentId: string, first: boolean) {
    const to = await this.recipient(userId);
    if (!to) return;
    const payment = await this.razorpay.payment(paymentId).catch(() => null);
    const amount = payment?.amount ?? price(current(sub.plan), false).total * 100;
    const plan = PLANS[sub.plan];
    const oneTime = sub.id.startsWith('order_');
    const rows: [string, string][] = [
      ['Amount paid', amount != null ? `${inr(amount)} (incl. 18% GST)` : '—'],
      ['Plan', oneTime ? `${plan.name} · 1 year, one-time payment` : `${plan.name} · ${cycle(sub.months)}`],
      ['Payment ID', paymentId],
      [oneTime ? 'Order ID' : 'Subscription ID', sub.id],
      ...(payment?.method ? ([['Method', payment.method.toUpperCase()]] as [string, string][]) : []),
      ['Date', fmtDate(payment?.created_at ? new Date(payment.created_at * 1000) : new Date())],
      ...(sub.currentEnd ? ([[oneTime ? 'Access until' : 'Next renewal', fmtDay(sub.currentEnd)]] as [string, string][]) : []),
    ];
    const until = sub.currentEnd ? fmtDay(sub.currentEnd) : null;
    await this.mail.sendOnce(`receipt:${paymentId}`, {
      to: to.email,
      subject: first ? `Welcome to Nimbus ${plan.name} — payment received` : `Your Nimbus ${plan.name} renewal receipt — ${amount != null ? inr(amount) : ''}`.trim(),
      html: layout(
        first ? `You're on ${plan.name}` : 'Renewal successful',
        rows,
        oneTime
          ? `Hi ${to.name}, thanks for your purchase! Your ${plan.name} plan is yours${until ? ` until ${until}` : ' for one year'} — ${plan.hoursPerMonth} gaming hours every month. This was a one-time payment: nothing will renew or be charged again. Here's your receipt.`
          : first
            ? `Hi ${to.name}, thanks for subscribing! Your ${plan.name} plan is active — ${plan.maxResolution} at up to ${plan.maxFps} FPS. Here's your receipt.`
            : `Hi ${to.name}, your ${plan.name} plan has renewed. Here's your receipt.`,
        { label: first ? 'Start streaming' : 'Manage subscription', href: `${this.site}${first ? '/dashboard' : '/dashboard/subscription'}` },
      ),
      text: `Hi ${to.name}, ${first ? `your Nimbus ${plan.name} plan is active.` : `your Nimbus ${plan.name} plan renewed.`}\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}`,
    });
  }

  async failed(userId: string, opts: { plan: PlanId; months: number; reason: string; subscriptionId?: string; paymentId?: string; renewal?: boolean }) {
    const to = await this.recipient(userId);
    if (!to) return;
    const plan = PLANS[opts.plan];
    const key = `failed:${opts.paymentId ?? `${opts.subscriptionId ?? userId}:${new Date().toISOString().slice(0, 13)}`}`;
    await this.mail.sendOnce(key, {
      to: to.email,
      subject: opts.renewal ? `Action needed: your Nimbus ${plan.name} renewal failed` : `Your Nimbus ${plan.name} payment didn’t go through`,
      html: layout(
        'Payment failed',
        [
          ['Plan', `${plan.name} · ${cycle(opts.months)}`],
          ['Reason', opts.reason.slice(0, 300)],
          ...(opts.paymentId ? ([['Payment ID', opts.paymentId]] as [string, string][]) : []),
          ['Date', fmtDate(new Date())],
        ],
        opts.renewal
          ? `Hi ${to.name}, we couldn't charge your ${plan.name} renewal. Razorpay will retry automatically — update your payment method to avoid losing access. Any amount debited will be refunded by your bank within 5–7 working days.`
          : `Hi ${to.name}, your payment for the ${plan.name} plan didn't go through, so the plan isn't active yet. Any amount debited will be refunded by your bank within 5–7 working days.`,
        { label: opts.renewal ? 'Update payment' : 'Try again', href: `${this.site}${opts.renewal ? '/dashboard/subscription' : `/plans?plan=${opts.plan}`}` },
      ),
      text: `Hi ${to.name}, your Nimbus ${plan.name} payment failed (${opts.reason}). ${this.site}/plans?plan=${opts.plan}`,
    });
  }

  async halted(userId: string, sub: Sub) {
    const to = await this.recipient(userId);
    if (!to) return;
    const plan = PLANS[sub.plan];
    await this.mail.sendOnce(`halted:${sub.id}:${sub.currentEnd?.getTime() ?? 0}`, {
      to: to.email,
      subject: `Your Nimbus ${plan.name} access is paused`,
      html: layout(
        'Access paused',
        [['Plan', plan.name], ['Subscription ID', sub.id]],
        `Hi ${to.name}, we couldn't renew your ${plan.name} plan after several attempts, so streaming is paused. Subscribe again to pick up where you left off — your library and saves are kept.`,
        { label: 'Renew now', href: `${this.site}/plans?plan=${sub.plan}` },
      ),
      text: `Hi ${to.name}, your Nimbus ${plan.name} access is paused after failed renewals. ${this.site}/plans?plan=${sub.plan}`,
    });
  }

  async cancelled(userId: string, sub: Sub) {
    const to = await this.recipient(userId);
    if (!to) return;
    const plan = PLANS[sub.plan];
    const until = sub.currentEnd ? fmtDay(sub.currentEnd) : null;
    await this.mail.sendOnce(`cancelled:${sub.id}`, {
      to: to.email,
      subject: `Your Nimbus ${plan.name} subscription is cancelled`,
      html: layout(
        'Subscription cancelled',
        [['Plan', plan.name], ...(until ? ([['Access until', until]] as [string, string][]) : []), ['Subscription ID', sub.id]],
        `Hi ${to.name}, your ${plan.name} plan won't renew. ${until ? `You can keep streaming until ${until}.` : ''} Changed your mind? You can resubscribe anytime.`,
        { label: 'Resubscribe', href: `${this.site}/dashboard/subscription` },
      ),
      text: `Hi ${to.name}, your Nimbus ${plan.name} subscription is cancelled${until ? `; access until ${until}` : ''}.`,
    });
  }

  async downgradeScheduled(userId: string, sub: Sub, to_: PlanId) {
    const to = await this.recipient(userId);
    if (!to) return;
    const from = PLANS[sub.plan];
    const next = PLANS[to_];
    const when = sub.currentEnd ? fmtDay(sub.currentEnd) : 'the end of this cycle';
    await this.mail.sendOnce(`downgrade:${sub.id}:${to_}:${sub.currentEnd?.getTime() ?? 0}`, {
      to: to.email,
      subject: `Plan change scheduled: ${from.name} → ${next.name}`,
      html: layout(
        'Plan change scheduled',
        [
          ['Current plan', from.name],
          ['New plan', next.name],
          ['Takes effect', when],
        ],
        `Hi ${to.name}, you'll keep ${from.name} until ${when}, then switch to ${next.name} at the next renewal.`,
        { label: 'Manage subscription', href: `${this.site}/dashboard/subscription` },
      ),
      text: `Hi ${to.name}, your Nimbus plan switches from ${from.name} to ${next.name} on ${when}.`,
    });
  }
}
