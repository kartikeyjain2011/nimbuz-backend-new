import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma, TrialPass } from '@prisma/client';
import { ActivityLog } from '../activity/activity-log.service';
import { ClerkService } from '../auth/auth';
import { TRIAL, trialPrice } from '../common/plans';
import { within } from '../outside/within';
import { PrismaService } from '../prisma/prisma.service';
import type { Tx } from '../prisma/sql';
import { trialMark } from '../users/marks';
import { refuseBlocked } from '../users/blocked';
import { UsersService } from '../users/users.service';
import { PurchaseMailService } from './purchase-mail.service';
import { RazorpayService, type RzOrder } from './razorpay.service';

/** Whoever joined the line in time keeps the pass, even if it runs out while they wait. */
const inLine: Prisma.QueueEntryWhereInput = { status: { in: ['waiting', 'ready'] } };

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
    private readonly events: ActivityLog,
  ) {}

  /** Latest pass (expiring stale unused ones on the way). */
  async status(userId: string) {
    await this.prisma.trialPass.updateMany({ where: { userId, status: 'unused', expiresAt: { lt: new Date() }, queue: { none: inLine } }, data: { status: 'expired' } });
    const ready = await this.usablePass(userId);
    const pass = ready ?? (await this.prisma.trialPass.findFirst({ where: { userId }, orderBy: { purchasedAt: 'desc' } }));
    return { pass, price: trialPrice(), minutes: TRIAL.minutes, validDays: TRIAL.validDays, canStart: !!ready };
  }

  /** A pass that can start a session right now, or null. */
  usablePass(userId: string) {
    return this.prisma.trialPass.findFirst({ where: { userId, status: 'unused', OR: [{ expiresAt: { gt: new Date() } }, { queue: { some: inLine } }] }, orderBy: { purchasedAt: 'desc' } });
  }

  async checkout(userId: string) {
    const user = await this.users.ensure(userId);
    refuseBlocked(user);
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
  async activate(userId: string, order: RzOrder, paymentId: string): Promise<{ trial: TrialPass; isNew: boolean; unfinished?: Error }> {
    let pass = await this.prisma.trialPass.findUnique({ where: { orderId: order.id } }), isNew = false;
    if (!pass) {
      await this.users.ensure(userId);
      const now = new Date();
      pass = await this.prisma
        .$transaction(async (tx) => {
          const bought = await tx.trialPass.create({
            data: { userId, orderId: order.id, paymentId, amount: order.amount_paid || order.amount, minutes: TRIAL.minutes, expiresAt: new Date(now.getTime() + TRIAL.validDays * 86_400_000) },
          });
          await this.events.add(tx, [{ type: 'trial.bought', userId, trialPassId: bought.id, sourceId: `pay:${paymentId}`, data: { amountPaise: bought.amount, minutes: bought.minutes, usableUntil: bought.expiresAt.toISOString() } }]);
          return bought;
        })
        .then((bought) => ((isNew = true), bought))
        .catch(async (e) => {
          const theirs = await this.prisma.trialPass.findUnique({ where: { orderId: order.id } });
          if (!theirs) throw e;
          return theirs; // the webhook was faster
        });
      this.log.log(`trial pass ${pass.id} for ${userId} (order ${order.id})`);
    }
    if (isNew) await this.mirror(userId, pass);
    try {
      await this.mails.receipt(userId, { id: order.id, plan: 'trial', months: 0, currentEnd: pass.expiresAt }, paymentId, true, { kind: 'trial' });
      return { trial: pass, isNew };
    } catch (e) {
      this.log.error(`trial receipt ${order.id}: ${(e as Error).message}`);
      return { trial: pass, isNew, unfinished: e as Error };
    }
  }

  /* The three steps below are part of the session's own transaction: the pass can't say something else than the session. */

  /** The session has begun. False = the pass is not available (any more). */
  async claim(tx: Tx, passId: string, sessionId: string, joinedAt: Date) {
    return (await tx.$executeRaw`UPDATE "TrialPass" SET "status" = 'active', "sessionId" = ${sessionId}, "startedAt" = clock_timestamp() WHERE "id" = ${passId} AND "status" IN ('unused', 'expired') AND "expiresAt" > ${joinedAt}`) === 1;
  }

  /** It was played, to the end or not: the pass is used. */
  used(tx: Tx, passId: string, seconds: number, at: Date) {
    return tx.$executeRaw`UPDATE "TrialPass" SET "status" = 'used', "usedSeconds" = LEAST(${seconds}::int, "minutes" * 60), "endedAt" = GREATEST(${at}, "startedAt") WHERE "id" = ${passId} AND "status" = 'active'`;
  }

  /** There was never a picture: the player still has the session they paid for, for at least another day. */
  giveBack(tx: Tx, passId: string) {
    return tx.$executeRaw`UPDATE "TrialPass" SET "status" = 'unused', "sessionId" = NULL, "startedAt" = NULL, "endedAt" = NULL, "expiresAt" = GREATEST("expiresAt", clock_timestamp() + interval '1 day') WHERE "id" = ${passId} AND "status" = 'active'`;
  }

  /** Bring the website's copy in line with the database. Throws when Clerk can't be reached, so it is tried again. */
  async mirrorPass(passId: string) {
    const pass = await this.prisma.trialPass.findUnique({ where: { id: passId } });
    if (pass) await this.copyToClerk(pass.userId, pass);
  }

  /** Copy the pass onto the Clerk user so the website can open the trial play pages without an API call. */
  private async mirror(userId: string, pass: TrialPass) {
    await this.copyToClerk(userId, pass).catch((e) => this.log.warn(`Clerk trial mirror failed: ${(e as Error).message}`));
  }

  private async copyToClerk(userId: string, pass: TrialPass) {
    await within(8_000, this.clerk.client.users.updateUserMetadata(userId, { publicMetadata: { trial: trialMark(pass) } }), 'no answer from Clerk').catch((e: Error & { status?: number }) => {
      if (e.status !== 404) throw e; // 404: the account is gone
    });
  }
}
