import { Injectable, Logger } from '@nestjs/common';
import { ClerkService } from '../auth/auth';
import { InvoiceService } from '../invoices/invoice.service';
import { ConfigService } from '@nestjs/config';
import { PlanId } from '@prisma/client';
import { current, PLANS, price, TRIAL } from '../common/plans';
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
    private readonly invoices: InvoiceService,
    private readonly clerk: ClerkService,
  ) {}

  private readonly log = new Logger(PurchaseMailService.name);

  private get site() {
    return (this.config.get<string>('SITE_URL') ?? (this.config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000').split(',')[0]).trim().replace(/\/$/, '');
  }

  /**
   * The person who is buying right now: their current sign-in email + name from Clerk (not the copy saved at sign-up),
   * falling back to the email they typed into Razorpay Checkout, then our stored copy.
   */
  private async buyer(userId: string, payment?: { email?: string; contact?: string } | null) {
    const clerkUser = await Promise.resolve()
      .then(() => this.clerk.client.users.getUser(userId))
      .catch(() => null);
    const primary = clerkUser?.emailAddresses.find((e) => e.id === clerkUser.primaryEmailAddressId)?.emailAddress ?? clerkUser?.emailAddresses[0]?.emailAddress;
    const stored = primary ? null : await this.users.ensure(userId).catch(() => null);
    const email = primary ?? (payment?.email && /@/.test(payment.email) && !/void@razorpay\.com$/i.test(payment.email) ? payment.email : undefined) ?? stored?.email ?? undefined;
    const fullName = [clerkUser?.firstName, clerkUser?.lastName].filter(Boolean).join(' ') || clerkUser?.username || stored?.name || null;
    const phone = payment?.contact || clerkUser?.phoneNumbers[0]?.phoneNumber || stored?.phone || null;
    return email ? { email, name: fullName?.split(' ')[0] ?? 'there', fullName, phone } : null;
  }

  private async recipient(userId: string) {
    return this.buyer(userId);
  }

  /** A successful charge. `first` = the purchase itself (vs a renewal). One-time purchases get a GST invoice PDF attached. */
  async receipt(userId: string, sub: Sub, paymentId: string, first: boolean, opts: { kind?: 'purchase' | 'upgrade' | 'trial' } = {}) {
    const isTrial = opts.kind === 'trial';
    const payment = await this.razorpay.payment(paymentId).catch(() => null);
    const to = await this.buyer(userId, payment);
    if (!to) {
      this.log.error(`receipt for ${paymentId}: no email address for buyer ${userId} — receipt not sent`);
      return;
    }
    const amount = payment?.amount ?? price(current(sub.plan), false).total * 100;
    const plan = PLANS[sub.plan];
    const oneTime = sub.id.startsWith('order_');
    const invoice = oneTime
      ? await this.invoices
          .ensure({
            userId,
            orderId: sub.id,
            paymentId,
            plan: sub.plan,
            kind: opts.kind ?? 'purchase',
            totalPaise: amount,
            billedName: to.fullName,
            billedEmail: to.email,
            billedPhone: to.phone,
            paymentMethod: payment?.method,
            validUntil: sub.currentEnd,
          })
          .catch((e) => {
            this.log.error(`invoice for ${sub.id} failed: ${(e as Error).message}`);
            return null;
          })
      : null;
    const rows: [string, string][] = [
      ...(invoice ? ([['Invoice no.', invoice.number]] as [string, string][]) : []),
      ['Billed to', to.fullName ? `${to.fullName} (${to.email})` : to.email],
      ['Amount paid', amount != null ? `${inr(amount)} (incl. 18% GST)` : '—'],
      ['Plan', isTrial ? `Trial · one ${TRIAL.minutes}-minute session` : oneTime ? `${plan.name} · 1 year, one-time payment` : `${plan.name} · ${cycle(sub.months)}`],
      ['Payment ID', paymentId],
      [oneTime ? 'Order ID' : 'Subscription ID', sub.id],
      ...(payment?.method ? ([['Method', payment.method.toUpperCase()]] as [string, string][]) : []),
      ['Date', fmtDate(payment?.created_at ? new Date(payment.created_at * 1000) : new Date())],
      ...(sub.currentEnd ? ([[isTrial ? 'Use by' : oneTime ? 'Access until' : 'Next renewal', fmtDay(sub.currentEnd)]] as [string, string][]) : []),
    ];
    const until = sub.currentEnd ? fmtDay(sub.currentEnd) : null;
    if (isTrial) {
      await this.mail.sendOnce(`receipt:${paymentId}`, {
        to: to.email,
        subject: `Your Nimbus ${TRIAL.minutes}-minute trial — payment received`,
        html: layout(
          `Your ${TRIAL.minutes}-minute trial is ready`,
          rows,
          `Hi ${to.name}, thanks for trying Nimbus! Pick any game and play for ${TRIAL.minutes} minutes in the cloud${until ? ` — use your pass by ${until}` : ''}. The session ends automatically when the time is up. ${invoice ? 'Your GST tax invoice is attached.' : ''}`,
          { label: 'Start my trial', href: `${this.site}/trial` },
        ),
        text: `Hi ${to.name}, your Nimbus ${TRIAL.minutes}-minute trial is ready. ${this.site}/trial\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}`,
        ...(invoice && { attachments: [{ kind: 'invoice' as const, id: invoice.id }] }),
      });
      return;
    }
    await this.mail.sendOnce(`receipt:${paymentId}`, {
      to: to.email,
      subject: first ? `Welcome to Nimbus ${plan.name} — payment received` : `Your Nimbus ${plan.name} renewal receipt — ${amount != null ? inr(amount) : ''}`.trim(),
      html: layout(
        first ? `You're on ${plan.name}` : 'Renewal successful',
        rows,
        oneTime
          ? `Hi ${to.name}, thanks for your purchase! Your ${plan.name} plan is yours${until ? ` until ${until}` : ' for one year'} — ${plan.hoursPerMonth} gaming hours every month. This was a one-time payment: nothing will renew or be charged again. ${invoice ? 'Your GST tax invoice is attached as a PDF.' : "Here's your receipt."}`
          : first
            ? `Hi ${to.name}, thanks for subscribing! Your ${plan.name} plan is active — ${plan.maxResolution} at up to ${plan.maxFps} FPS. Here's your receipt.`
            : `Hi ${to.name}, your ${plan.name} plan has renewed. Here's your receipt.`,
        { label: first ? 'Start streaming' : 'Manage subscription', href: `${this.site}${first ? '/dashboard' : '/dashboard/subscription'}` },
      ),
      text: `Hi ${to.name}, ${first ? `your Nimbus ${plan.name} plan is active.` : `your Nimbus ${plan.name} plan renewed.`}\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}`,
      ...(invoice && { attachments: [{ kind: 'invoice' as const, id: invoice.id }] }),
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
