import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlanId, type WaitlistEntry } from '@prisma/client';
import { current, PLANS, price } from '../common/plans';
import { inr, layout, MailService } from '../mail/mail.service';
import { within } from '../outside/within';
import { PrismaService } from '../prisma/prisma.service';
import { RazorpayService, type RzSubscription } from '../subscriptions/razorpay.service';
import { ClerkService } from '../auth/auth';
import { MetricsService } from '../metrics/metrics.service';
import { waitlistMark } from '../users/marks';
import { UsersService } from '../users/users.service';

const fmtDate = (d: Date) => d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
const cycle = (m: number) => `${m} month${m > 1 ? 's' : ''}`;

@Injectable()
export class WaitlistService {
  private readonly log = new Logger(WaitlistService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly mail: MailService,
    private readonly razorpay: RazorpayService,
    private readonly config: ConfigService,
    private readonly clerk: ClerkService,
    private readonly metrics: MetricsService,
  ) {}

  private get site() {
    return (this.config.get<string>('SITE_URL') ?? (this.config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000').split(',')[0]).trim().replace(/\/$/, '');
  }

  async me(userId: string) {
    const entry = await this.prisma.waitlistEntry.findUnique({ where: { userId } });
    const reserved = await this.prisma.waitlistEntry.count({ where: { status: { in: ['reserved', 'approved'] } } });
    return { entry, reserved };
  }

  /** Copy the spot onto the Clerk user so the website can gate access without calling the API. If Clerk doesn't answer, ClerkMessages.compare makes up for it. */
  private async mirror(userId: string, entry: WaitlistEntry) {
    await within(8_000, this.clerk.client.users.updateUserMetadata(userId, { publicMetadata: { waitlist: waitlistMark(entry) } }), 'no answer from Clerk').catch((e) => this.log.warn(`Clerk waitlist mirror failed: ${(e as Error).message}`));
  }

  list(status?: string) {
    const where = status && ['reserved', 'approved', 'failed'].includes(status) ? { status: status as 'reserved' | 'approved' | 'failed' } : {};
    return this.prisma.waitlistEntry.findMany({ where, orderBy: { position: 'asc' }, take: 500, include: { user: { select: { email: true, name: true } } } });
  }

  /** Let people in: by id, or the next N reserved spots in order. Each gets access + a "you're in" email (once). */
  async approve(opts: { ids?: string[]; next?: number }) {
    const targets = opts.ids?.length
      ? await this.prisma.waitlistEntry.findMany({ where: { id: { in: opts.ids }, status: 'reserved' }, orderBy: { position: 'asc' } })
      : await this.prisma.waitlistEntry.findMany({ where: { status: 'reserved' }, orderBy: { position: 'asc' }, take: opts.next });
    const approved: number[] = [];
    for (const t of targets) {
      const entry = await this.prisma.$transaction(async (tx) => {
        const r = await tx.waitlistEntry.updateMany({ where: { id: t.id, status: 'reserved' }, data: { status: 'approved', approvedAt: new Date() } });
        if (!r.count) return null;
        const entry = await tx.waitlistEntry.findUniqueOrThrow({ where: { id: t.id }, include: { user: true } });
        const email = entry.user.email ?? entry.email;
        if (email) {
          const name = entry.user.name?.split(' ')[0] ?? 'there';
          await this.mail.put(tx, `waitlist-approved:${entry.id}`, {
            to: email,
            subject: `You're in! Your Nimbus ${PLANS[entry.plan].name} rig is ready`,
            html: layout(
              "You're in 🎮",
              [
                ['Waitlist spot', `#${entry.position}`],
                ['Plan', PLANS[entry.plan].name],
              ],
              `Hi ${name}, the wait is over — your Nimbus access is live. Sign in and start streaming your games.`,
              { label: 'Start streaming', href: `${this.site}/dashboard` },
            ),
            text: `Hi ${name}, your Nimbus access is live (spot #${entry.position}). ${this.site}/dashboard`,
          });
        }
        return entry;
      });
      if (!entry) continue;
      await this.mirror(entry.userId, entry);
      this.metrics.waitlist.inc({ event: 'approved' });
      approved.push(entry.position);
    }
    void this.mail.drain();
    this.log.log(`Approved waitlist spots: ${approved.join(', ') || 'none'}`);
    return { approved: approved.length, positions: approved };
  }

  /** Clerk invitations for people who don't have an account yet; Clerk emails them a sign-up link to the waitlist. */
  async invite(emails: string[]) {
    const results = await Promise.all(
      [...new Set(emails.map((e) => e.trim().toLowerCase()))].map(async (emailAddress) => {
        try {
          await this.clerk.client.invitations.createInvitation({ emailAddress, redirectUrl: `${this.site}/waitlist`, publicMetadata: { invitedToWaitlist: true }, ignoreExisting: true });
          this.metrics.waitlist.inc({ event: 'invited' });
          return { email: emailAddress, invited: true };
        } catch (e) {
          return { email: emailAddress, invited: false, error: (e as { errors?: { message?: string }[] }).errors?.[0]?.message ?? (e as Error).message };
        }
      }),
    );
    return { invited: results.filter((r) => r.invited).length, results };
  }

  /** Payment charged → reserve the spot (once) and send the receipt + confirmation mails. */
  async reserve(userId: string, remote: RzSubscription, paymentId?: string) {
    const existing = await this.prisma.waitlistEntry.findUnique({ where: { userId } });
    if (existing && existing.status !== 'failed') return existing; // reserved or approved: done

    const user = await this.users.ensure(userId);
    const plan = remote.notes?.plan as PlanId;
    const months = Number(remote.notes?.months);
    const payment = paymentId ? await this.razorpay.payment(paymentId).catch(() => null) : null;
    const amount = paymentId ? (payment?.amount ?? price(current(plan), remote.notes?.founding === '1').total * 100) : null;
    const data = { email: user.email, plan, months, status: 'reserved' as const, razorpaySubscriptionId: remote.id, paymentId: paymentId ?? null, amount, failReason: null };

    // conditional on "not reserved yet" so the browser verify and the webhook can't both send the mails; the spot and its
    // mails are saved together
    const entry = await this.prisma.$transaction(async (tx) => {
      const count = existing
        ? (await tx.waitlistEntry.updateMany({ where: { userId, status: 'failed' }, data })).count
        : (await tx.waitlistEntry.createMany({ data: [{ userId, ...data }], skipDuplicates: true })).count;
      if (!count) return null;
      const entry = await tx.waitlistEntry.findUniqueOrThrow({ where: { userId } });
      if (!user.email) return entry;
      const name = user.name?.split(' ')[0] ?? 'there';
      const paidAt = payment?.created_at ? new Date(payment.created_at * 1000) : new Date();
      const rows: [string, string][] = [
        ['Amount paid', amount != null ? inr(amount) : '—'],
        ['Plan', `${PLANS[plan].name} · ${cycle(months)}`],
        ['Payment ID', paymentId ?? '—'],
        ['Subscription ID', remote.id],
        ...(payment?.method ? ([['Method', payment.method.toUpperCase()]] as [string, string][]) : []),
        ['Date', fmtDate(paidAt)],
      ];
      // receipt only for a new charge — reserving with an existing plan (claim) costs nothing.
      // Same key as the plan-purchase receipt, so a waitlist purchase gets one receipt, not two.
      if (paymentId) {
        await this.mail.put(tx, `receipt:${paymentId}`, {
          to: user.email,
          subject: `Payment received — ${amount != null ? inr(amount) : PLANS[plan].name} for Nimbus ${PLANS[plan].name}`,
          html: layout('Payment received', rows, `Hi ${name}, thanks for your payment. Here's your receipt for the Nimbus waitlist reservation.`),
          text: `Hi ${name}, we received your payment.\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}`,
        });
      }
      await this.mail.put(tx, `waitlist-reserved:${entry.id}`, {
        to: user.email,
        subject: `You're on the Nimbus waitlist — spot #${entry.position}`,
        html: layout(
          `Spot #${entry.position} is yours`,
          [
            ['Waitlist spot', `#${entry.position}`],
            ['Plan', PLANS[plan].name],
            ['Reserved on', fmtDate(entry.updatedAt)],
          ],
          `Hi ${name}, your place on the Nimbus waitlist is confirmed. We'll email you the moment your rig is ready — your ${PLANS[plan].name} plan starts streaming from day one.`,
          { label: 'View your reservation', href: `${this.site}/waitlist` },
        ),
        text: `Hi ${name}, your Nimbus waitlist spot #${entry.position} is confirmed (${PLANS[plan].name} plan). ${this.site}/waitlist`,
      });
      return entry;
    });
    if (!entry) return this.prisma.waitlistEntry.findUniqueOrThrow({ where: { userId } });
    void this.mail.drain();

    this.metrics.waitlist.inc({ event: 'reserved' });
    await this.mirror(userId, entry);
    this.log.log(`Waitlist #${entry.position} reserved for ${userId} (${plan}, ${cycle(months)})`);
    return entry;
  }

  /** Payment failed / not charged → record it and send the failure mail (once per attempt). */
  async fail(userId: string, opts: { reason: string; plan?: PlanId; months?: number; subscriptionId?: string; paymentId?: string }) {
    const existing = await this.prisma.waitlistEntry.findUnique({ where: { userId } });
    if (existing && existing.status !== 'failed') return existing; // reserved or approved: done
    const attempt = opts.paymentId ?? opts.subscriptionId;
    if (existing && attempt && (existing.paymentId === attempt || existing.razorpaySubscriptionId === attempt) && existing.failReason) return existing; // already mailed for this attempt

    const user = await this.users.ensure(userId);
    const plan = opts.plan ?? existing?.plan ?? 'basic';
    const months = opts.months ?? existing?.months ?? 1;
    const reason = opts.reason.slice(0, 300) || 'Payment failed';
    const data = { email: user.email, plan, months, status: 'failed' as const, razorpaySubscriptionId: opts.subscriptionId ?? null, paymentId: opts.paymentId ?? null, failReason: reason };
    const entry = await this.prisma.waitlistEntry.upsert({ where: { userId }, create: { userId, ...data }, update: data });

    this.metrics.waitlist.inc({ event: 'failed' });
    this.log.warn(`Waitlist payment failed for ${userId}: ${reason}`);
    if (user.email) {
      const name = user.name?.split(' ')[0] ?? 'there';
      await this.mail.sendOnce(`failed:${opts.paymentId ?? `${attempt ?? userId}:${new Date().toISOString().slice(0, 13)}`}`, {
        to: user.email,
        subject: 'Your Nimbus waitlist payment didn’t go through',
        html: layout(
          'Payment failed — spot not reserved',
          [
            ['Plan', `${PLANS[plan].name} · ${cycle(months)}`],
            ['Reason', reason],
            ...(opts.paymentId ? ([['Payment ID', opts.paymentId]] as [string, string][]) : []),
            ['Date', fmtDate(new Date())],
          ],
          `Hi ${name}, we couldn't complete your payment, so your waitlist spot hasn't been reserved yet. If any amount was debited it will be refunded automatically by your bank within 5–7 working days.`,
          { label: 'Try again', href: `${this.site}/waitlist?plan=${plan}` },
        ),
        text: `Hi ${name}, your Nimbus waitlist payment failed (${reason}). Your spot isn't reserved yet. Try again: ${this.site}/waitlist?plan=${plan}`,
      });
    }
    return entry;
  }
}
