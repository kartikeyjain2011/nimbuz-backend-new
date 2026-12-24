import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { TrialPass } from '@prisma/client';
import { ClerkService } from '../auth/auth';
import { TRIAL, trialPrice } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { PurchaseMailService } from './purchase-mail.service';
import { RazorpayService, type RzOrder } from './razorpay.service';

/** A pass that can still start a session. */
const usable = (p: TrialPass | null) => !!p && p.status === 'unused' && p.expiresAt > new Date();

/**
 * ₹99 trial pack: a one-time Razorpay order for a single TRIAL.minutes session on Standard-tier games,
 * usable within TRIAL.validDays. Playing happens through the separate trial queue (SessionsService).
 */
@Injectable()
export class TrialService {
  private readonly log = new Logger(TrialService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly razorpay: RazorpayService,
    private readonly users: UsersService,
    private readonly mails: PurchaseMailService,
    private readonly clerk: ClerkService,
  ) {}

  /** Latest pass (expiring stale unused ones on the way). */
  async status(userId: string) {
    await this.prisma.trialPass.updateMany({ where: { userId, status: 'unused', expiresAt: { lt: new Date() } }, data: { status: 'expired' } });
    const pass = await this.prisma.trialPass.findFirst({ where: { userId }, orderBy: { purchasedAt: 'desc' } });
    return { pass, price: trialPrice(), minutes: TRIAL.minutes, validDays: TRIAL.validDays, canStart: usable(pass) };
  }

  /** A pass that can start a session right now, or null. */
  async usablePass(userId: string) {
    const { pass } = await this.status(userId);
    return usable(pass) ? pass : null;
  }

  async checkout(userId: string) {
    const user = await this.users.ensure(userId);
    const current = await this.prisma.trialPass.findFirst({ where: { userId, status: { in: ['unused', 'active'] }, expiresAt: { gt: new Date() } } });
    if (current) throw new BadRequestException({ code: 'TRIAL_ALREADY_OWNED', message: 'You already have a trial pass — use it first' });
    const p = trialPrice();
    const order = await this.razorpay.createOrder(p.total, `nbt_${Date.now().toString(36)}`, { userId, plan: 'trial', kind: 'trial', minutes: String(TRIAL.minutes) });
    return {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      key: this.razorpay.keyId,
      prefill: { name: user.name ?? undefined, email: user.email ?? undefined },
      price: p,
      minutes: TRIAL.minutes,
    };
  }

  /** Paid order → trial pass (once per order, safe for browser verify + webhook) + receipt with GST invoice. */
  async activate(userId: string, order: RzOrder, paymentId: string) {
    let pass = await this.prisma.trialPass.findUnique({ where: { orderId: order.id } });
    if (!pass) {
      await this.users.ensure(userId);
      const now = new Date();
      pass = await this.prisma.trialPass
        .create({
          data: { userId, orderId: order.id, paymentId, amount: order.amount_paid || order.amount, minutes: TRIAL.minutes, expiresAt: new Date(now.getTime() + TRIAL.validDays * 86_400_000) },
        })
        .catch(async () => (await this.prisma.trialPass.findUnique({ where: { orderId: order.id } }))!); // lost the race to the webhook
      this.log.log(`trial pass ${pass.id} for ${userId} (order ${order.id})`);
    }
    await this.mirror(userId, pass);
    await this.mails
      .receipt(userId, { id: order.id, plan: 'trial', months: 0, currentEnd: pass.expiresAt }, paymentId, true, { kind: 'trial' })
      .catch((e) => this.log.error(`trial receipt ${order.id}: ${(e as Error).message}`));
    return { trial: pass };
  }

  /** Claim the pass for a session (atomic, so it can't start two sessions). */
  async start(passId: string, sessionId: string) {
    const r = await this.prisma.trialPass.updateMany({ where: { id: passId, status: 'unused', expiresAt: { gt: new Date() } }, data: { status: 'active', sessionId, startedAt: new Date() } });
    if (!r.count) throw new BadRequestException({ code: 'TRIAL_USED', message: 'This trial pass has already been used' });
    const pass = await this.prisma.trialPass.findUniqueOrThrow({ where: { id: passId } });
    await this.mirror(pass.userId, pass);
  }

  /** The trial session ended (time up, or the player left): the pass is used. */
  async finish(passId: string, usedSeconds: number) {
    await this.prisma.trialPass.updateMany({ where: { id: passId, status: { in: ['unused', 'active'] } }, data: { status: 'used', usedSeconds, endedAt: new Date() } });
    const pass = await this.prisma.trialPass.findUnique({ where: { id: passId } });
    if (pass) await this.mirror(pass.userId, pass);
  }

  /** Copy the pass onto the Clerk user so the website can open the trial play pages without an API call. */
  private async mirror(userId: string, pass: TrialPass) {
    await this.clerk.client.users
      .updateUserMetadata(userId, { publicMetadata: { trial: { status: pass.status, minutes: pass.minutes, expiresAt: Math.floor(pass.expiresAt.getTime() / 1000) } } })
      .catch((e) => this.log.warn(`Clerk trial mirror failed: ${(e as Error).message}`));
  }
}
