import { createHash } from 'node:crypto';
import { BadRequestException, Body, Controller, ForbiddenException, Get, Global, Headers, HttpCode, Module, NotFoundException, Param, Post, Query, Req, Res, ServiceUnavailableException, type RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PlanId } from '@prisma/client';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsEnum, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { WaitlistService } from '../waitlist/waitlist.service';
import type { Request, Response } from 'express';
import { InvoiceService } from '../invoices/invoice.service';
import { ActivityLog } from '../activity/activity-log.service';
import { CurrentUser, Public, type AuthUser } from '../auth/auth';
import { activePlan, TRIAL, trialPrice } from '../common/plans';
import { TurnstileService } from '../common/turnstile.service';
import { Inbox } from '../outside/inbox.service';

/** The browser's IP: the website forwards it as x-nimbus-client-ip (its own server calls us); else the proxy chain. */
const clientIp = (req: Request) => (req.headers['x-nimbus-client-ip'] as string | undefined)?.split(',')[0].trim() || req.ip;
import { PurchaseMailService } from './purchase-mail.service';
import { PaymentsComparison } from './payments-comparison.service';
import { leanMessage, RazorpayService, type RzSubscription } from './razorpay.service';
import { SubscriptionsService } from './subscriptions.service';
import { TrialService } from './trial.service';

class CheckoutDto {
  @IsIn(['standard', 'performance']) plan!: PlanId;
  /** billing is yearly only; accepted for older clients */
  @IsOptional() @IsIn([12]) months?: number;
  /** true = this purchase reserves a pre-launch waitlist spot */
  @IsOptional() @IsBoolean() waitlist?: boolean;
  /** Cloudflare Turnstile token (required for waitlist checkouts when TURNSTILE_SECRET_KEY is set) */
  @IsOptional() @IsString() turnstileToken?: string;
}

class ClaimDto {
  @IsOptional() @IsString() turnstileToken?: string;
}

class ApproveDto {
  /** specific waitlist entry ids … */
  @IsOptional() @IsArray() @IsString({ each: true }) ids?: string[];
  /** … or the next N reserved spots in order */
  @IsOptional() @IsInt() @Min(1) @Max(1000) next?: number;
}

class InviteDto {
  @IsArray() @ArrayMaxSize(100) @IsEmail({}, { each: true }) emails!: string[];
}

class PlanFailedDto {
  @IsString() @MaxLength(300) reason!: string;
  @IsEnum(PlanId) plan!: PlanId;
  @IsIn([1, 3, 6, 12]) months!: number;
  @IsOptional() @IsString() subscriptionId?: string;
  @IsOptional() @IsString() orderId?: string;
  @IsOptional() @IsString() paymentId?: string;
}

class WaitlistFailedDto {
  @IsString() @MaxLength(300) reason!: string;
  @IsOptional() @IsEnum(PlanId) plan?: PlanId;
  @IsOptional() @IsIn([1, 3, 6, 12]) months?: number;
  @IsOptional() @IsString() subscriptionId?: string;
  @IsOptional() @IsString() orderId?: string;
  @IsOptional() @IsString() paymentId?: string;
}

/** Waitlist reserve() input for the plan the user already holds (works for one-time orders and legacy subscriptions). */
const heldPlan = (userId: string, sub: { razorpaySubscriptionId: string; plan: PlanId; months: number; founding: boolean }) =>
  ({ id: sub.razorpaySubscriptionId, plan_id: '', status: 'active', notes: { userId, plan: sub.plan, months: String(sub.months), ...(sub.founding && { founding: '1' }) } }) as RzSubscription;

/** ₹99 trial pack: one 10-minute session. Pay with Razorpay Checkout, then verify via POST /v1/subscription/verify. */
@ApiTags('trial')
@ApiBearerAuth()
@Controller('trial')
export class TrialController {
  constructor(
    private readonly trial: TrialService,
    private readonly config: ConfigService,
  ) {}

  /** The caller's trial pass (if any), price and whether it can start a session now. */
  @Get()
  status(@CurrentUser() { userId }: AuthUser) {
    return this.trial.status(userId);
  }

  /** Public: price and length, for the /trial page before sign-in. */
  @Public()
  @Get('info')
  info() {
    return { price: trialPrice(), minutes: TRIAL.minutes, validDays: TRIAL.validDays };
  }

  /** Pre-launch (WAITLIST_MODE=true) nobody can play yet, so no trial is sold: a pass runs out after TRIAL.validDays. */
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('checkout')
  checkout(@CurrentUser() { userId }: AuthUser) {
    if (this.config.get('WAITLIST_MODE') === 'true') throw new ServiceUnavailableException({ code: 'TRIAL_NOT_OPEN', message: "Trials aren't open yet. You haven't been charged." });
    return this.trial.checkout(userId);
  }
}

@ApiTags('waitlist')
@ApiBearerAuth()
@Controller('waitlist')
export class WaitlistController {
  constructor(
    private readonly waitlist: WaitlistService,
    private readonly subs: SubscriptionsService,
    private readonly razorpay: RazorpayService,
    private readonly turnstile: TurnstileService,
    private readonly config: ConfigService,
  ) {}

  private admin(userId: string) {
    const admins = (this.config.get<string>('ADMIN_USER_IDS') ?? '').split(',').map((s) => s.trim());
    if (!admins.includes(userId)) throw new ForbiddenException();
  }

  /**
   * The caller's reservation (if any) and how many spots are reserved overall.
   * Pre-launch (WAITLIST_MODE=true): a paying subscriber without a spot gets one here automatically.
   */
  @Get('me')
  async me(@CurrentUser() { userId }: AuthUser) {
    const mine = await this.waitlist.me(userId);
    if (this.config.get('WAITLIST_MODE') !== 'true' || (mine.entry && mine.entry.status !== 'failed')) return mine;
    const sub = await this.subs.current(userId);
    if (!sub || !activePlan(sub)) return mine;
    await this.waitlist.reserve(userId, heldPlan(userId, sub));
    return this.waitlist.me(userId);
  }

  /** Admin: every waitlist entry in spot order (?status=reserved|approved|failed). */
  @Get('admin/entries')
  entries(@CurrentUser() { userId }: AuthUser, @Query('status') status?: string) {
    this.admin(userId);
    return this.waitlist.list(status);
  }

  /** Admin: let people in — marks them approved, unlocks their dashboard and emails "you're in". */
  @Post('admin/approve')
  @HttpCode(200)
  approve(@CurrentUser() { userId }: AuthUser, @Body() dto: ApproveDto) {
    this.admin(userId);
    if (!dto.ids?.length && !dto.next) throw new BadRequestException('Pass ids or next');
    return this.waitlist.approve(dto);
  }

  /** Admin: Clerk invitations for people without a Nimbus account yet (they sign up, buy a plan, get a spot). */
  @Post('admin/invite')
  @HttpCode(200)
  invite(@CurrentUser() { userId }: AuthUser, @Body() dto: InviteDto) {
    this.admin(userId);
    return this.waitlist.invite(dto.emails);
  }

  /** Already paying for a plan → reserve a spot with it, no second payment. */
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('claim')
  async claim(@CurrentUser() { userId }: AuthUser, @Body() dto: ClaimDto, @Req() req: Request) {
    await this.turnstile.assertHuman(dto.turnstileToken, clientIp(req));
    const sub = await this.subs.sync(userId).catch(() => this.subs.current(userId));
    if (!sub || !activePlan(sub)) throw new ForbiddenException({ code: 'NO_PLAN', message: 'Buy a plan to reserve your waitlist spot' });
    return this.waitlist.reserve(userId, heldPlan(userId, sub));
  }

  /** Checkout reported a failed / abandoned payment → record it and send the failure mail. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('failed')
  @HttpCode(200)
  async failed(@CurrentUser() { userId }: AuthUser, @Body() dto: WaitlistFailedDto) {
    if (dto.orderId) {
      const order = await this.razorpay.fetchOrder(dto.orderId).catch(() => null);
      if (order?.notes?.userId !== userId) throw new ForbiddenException('This payment does not belong to this account');
      if (order.status === 'paid') return this.waitlist.reserve(userId, { id: order.id, plan_id: '', status: 'active', notes: order.notes } as RzSubscription, dto.paymentId);
      return this.waitlist.fail(userId, { ...dto, subscriptionId: order.id });
    }
    if (dto.subscriptionId) {
      const remote = await this.razorpay.fetch(dto.subscriptionId).catch(() => null);
      if (remote?.notes?.userId !== userId) throw new ForbiddenException('Subscription does not belong to this account');
      if (remote.status === 'active') return this.waitlist.reserve(userId, remote, dto.paymentId); // it went through after all
    }
    return this.waitlist.fail(userId, dto);
  }
}

class VerifyDto {
  @IsString() razorpay_payment_id!: string;
  /** one-time plan purchase */
  @IsOptional() @IsString() razorpay_order_id?: string;
  /** legacy auto-renewing subscription */
  @IsOptional() @IsString() razorpay_subscription_id?: string;
  @IsString() razorpay_signature!: string;
}

class ChangeDto {
  @IsEnum(PlanId) plan!: PlanId;
}

@ApiTags('subscription')
@ApiBearerAuth()
@Controller()
export class SubscriptionsController {
  constructor(
    private readonly subs: SubscriptionsService,
    private readonly razorpay: RazorpayService,
    private readonly turnstile: TurnstileService,
    private readonly config: ConfigService,
    private readonly invoices: InvoiceService,
    private readonly events: ActivityLog,
    private readonly inbox: Inbox,
  ) {}

  /** Public: yearly prices (with GST) and how many founding spots are left. */
  @Public()
  @Get('pricing')
  pricing() {
    return this.subs.pricing();
  }

  /** Current subscription, refreshed from Razorpay. `playable` = a paid cycle is running. */
  @Get('subscription')
  async current(@CurrentUser() { userId }: AuthUser) {
    const sub = await this.subs.sync(userId).catch(() => this.subs.current(userId));
    return sub && { ...sub, playable: activePlan(sub) !== null };
  }

  /** The caller's GST invoices (newest first). */
  @Get('subscription/invoices')
  invoiceList(@CurrentUser() { userId }: AuthUser) {
    return this.invoices.forUser(userId);
  }

  /** Download one of the caller's invoices as a PDF. */
  @Get('subscription/invoices/:id/pdf')
  async invoicePdf(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Res() res: Response) {
    const inv = await this.invoices.get(id).catch(() => null);
    if (!inv || inv.userId !== userId) throw new NotFoundException('Invoice not found');
    const pdf = await this.invoices.render(inv);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Nimbus-Invoice-${inv.number.replace(/\//g, '-')}.pdf"`);
    res.send(pdf);
  }

  @Get('subscription/payments')
  payments(@CurrentUser() { userId }: AuthUser) {
    return this.subs.payments(userId);
  }

  // a real buyer opens checkout a handful of times; bots hammering it get a 429
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('subscription/checkout')
  async checkout(@CurrentUser() { userId }: AuthUser, @Body() dto: CheckoutDto, @Req() req: Request) {
    if (dto.waitlist) await this.turnstile.assertHuman(dto.turnstileToken, clientIp(req));
    // pre-launch: every purchase (incl. /plans after sign-in) reserves a waitlist spot
    const waitlist = dto.waitlist || this.config.get('WAITLIST_MODE') === 'true';
    return this.subs.checkout(userId, dto.plan, waitlist);
  }

  @Post('subscription/verify')
  verify(@CurrentUser() { userId }: AuthUser, @Body() dto: VerifyDto) {
    if (dto.razorpay_order_id) return this.subs.verifyOrder(userId, dto.razorpay_order_id, dto.razorpay_payment_id, dto.razorpay_signature);
    if (!dto.razorpay_subscription_id) throw new BadRequestException('razorpay_order_id is required');
    return this.subs.verify(userId, dto.razorpay_payment_id, dto.razorpay_subscription_id, dto.razorpay_signature);
  }

  /** Checkout reported a failed payment → "payment failed" email (skipped if it actually went through). */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('subscription/failed')
  @HttpCode(200)
  failed(@CurrentUser() { userId }: AuthUser, @Body() dto: PlanFailedDto) {
    return this.subs.reportFailed(userId, dto);
  }

  @Post('subscription/downgrade')
  downgrade(@CurrentUser() { userId }: AuthUser, @Body() dto: ChangeDto) {
    return this.subs.downgrade(userId, dto.plan);
  }

  @Post('subscription/cancel')
  cancel(@CurrentUser() { userId }: AuthUser) {
    return this.subs.cancel(userId);
  }

  /**
   * Razorpay Dashboard → Webhooks → `/v1/webhooks/razorpay`, with the events in RZ_EVENTS. Razorpay wants an answer within
   * 5 seconds and switches a webhook off that fails for a day: so it is only checked and written down here.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 3000 } }) // many people's messages come from one address
  @Post('webhooks/razorpay')
  @HttpCode(200)
  async webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string, @Headers('x-razorpay-event-id') eventId?: string) {
    if (!req.rawBody || !signature || !this.razorpay.verifyWebhook(req.rawBody, signature)) {
      await this.events.suspicious({ type: 'tamper.bad_signature', userId: null, reason: 'razorpay_webhook' }, req.ip);
      throw new BadRequestException('Invalid signature');
    }
    const id = eventId?.slice(0, 200) || `sha256:${createHash('sha256').update(req.rawBody).digest('hex')}`;
    const body = req.body as { event?: string; payload?: Parameters<typeof leanMessage>[0] };
    const isNew = await this.inbox.receive('razorpay', id, String(body.event), leanMessage(body.payload));
    return { ok: true, ...(!isNew && { duplicate: true }) };
  }
}

@Global()
@Module({
  controllers: [SubscriptionsController, WaitlistController, TrialController],
  providers: [SubscriptionsService, RazorpayService, WaitlistService, PurchaseMailService, TrialService, PaymentsComparison],
  exports: [SubscriptionsService, TrialService],
})
export class SubscriptionsModule {}
