import { createHmac, timingSafeEqual } from 'node:crypto';
import { BadGatewayException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BILLING_MONTHS, PLANS, price, type ActivePlanId } from '../common/plans';
import { reason } from '../outside/within';

const API = 'https://api.razorpay.com/v1';

export type RzSubscription = {
  id: string;
  plan_id: string;
  status: string;
  current_start?: number | null;
  current_end?: number | null;
  /** charges collected so far (1 after the first payment) */
  paid_count?: number;
  /** a plan change is queued for the next renewal */
  has_scheduled_changes?: boolean;
  notes?: Record<string, string>;
};

export type RzOrder = { id: string; amount: number; amount_paid: number; currency: string; status: 'created' | 'attempted' | 'paid'; receipt?: string; notes?: Record<string, string>; created_at?: number };
export type RzPayment = { id: string; order_id?: string | null; invoice_id?: string | null; amount: number; currency: string; status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed'; method?: string; created_at?: number; error_description?: string; notes?: Record<string, string> };
/** What we keep of a message: what it is about and the states it named. */
export type RzMessage = Partial<Record<'payment' | 'order' | 'subscription', { id: string; order_id?: string; status?: string; amount?: number; created_at?: number }>>;
/** The events we can do something with. The webhook at Razorpay has exactly these switched on. */
export const RZ_EVENTS = ['order.paid', 'payment.captured', 'payment.failed', 'subscription.activated', 'subscription.charged', 'subscription.pending', 'subscription.halted', 'subscription.cancelled', 'subscription.completed', 'subscription.updated'] as const;

/** A message without names, addresses, phone numbers and card details: those stay at Razorpay. */
export function leanMessage(payload: Record<string, { entity?: Record<string, unknown> }> | undefined): RzMessage {
  const keep = ['id', 'order_id', 'status', 'amount', 'created_at'];
  return Object.fromEntries((['payment', 'order', 'subscription'] as const).flatMap((k) => (payload?.[k]?.entity?.id ? [[k, Object.fromEntries(keep.filter((f) => payload[k].entity![f] != null).map((f) => [f, payload[k].entity![f]]))]] : [])));
}

export type RzWebhook = { id: string; url: string; active: boolean; events: Record<string, boolean> | string[] };

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** What customers read. Razorpay's own words ("Authentication failed") are about us, not about them; they go to the log. */
const UNAVAILABLE = { code: 'PAYMENTS_UNAVAILABLE', message: "Payments aren't available right now. Please try again later." };
const REFUSED = { code: 'PAYMENT_REFUSED', message: "This payment couldn't be processed. Please try again, or contact support." };

/** Razorpay has never heard of this id, or it is an order older than 180 days: those it no longer shows. */
export class NotAtRazorpay extends BadGatewayException {
  constructor(said?: string) {
    super(REFUSED, { cause: new Error(said ?? 'Razorpay does not know it') });
  }
}
/** Razorpay takes no time before this one: 1 January 2000. */
const EARLIEST = 946_684_800;

@Injectable()
export class RazorpayService {
  private readonly log = new Logger(RazorpayService.name);
  private readonly planCache = new Map<string, string>();
  constructor(private readonly config: ConfigService) {}

  get keyId() {
    return this.config.getOrThrow<string>('RAZORPAY_KEY_ID');
  }

  private async rz<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const auth = Buffer.from(`${this.keyId}:${this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET')}`).toString('base64');
    let res: Response;
    try {
      res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      const said = `Razorpay can't be reached: ${reason(e)}`;
      this.log.error(`${method} ${path}: ${said}`);
      throw new ServiceUnavailableException(UNAVAILABLE, { cause: new Error(said) });
    }
    const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; description?: string; field?: string } };
    if (res.ok) return json as T;
    const { code, description, field } = json.error ?? {};
    if (res.status === 404 || (res.status === 400 && /id provided does not exist|older than \d+ days/i.test(description ?? ''))) throw new NotAtRazorpay(description);
    const said = `Razorpay answered ${res.status} ${code ?? ''} ${description ?? ''}${field ? ` (${field})` : ''}${res.status === 401 ? ' — check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET' : ''}`, cause = new Error(said);
    this.log.error(`${method} ${path}: ${said}`);
    // our keys, too many requests, or trouble at their end: nothing the customer can do about it
    if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) throw new ServiceUnavailableException(UNAVAILABLE, { cause });
    throw new BadGatewayException(REFUSED, { cause });
  }

  /**
   * Yearly Razorpay plan for a Nimbus plan at the founding or regular price (GST included), created on first use.
   * The price is part of the key, so changing PRICES creates new Razorpay plans instead of reusing stale ones.
   */
  async planId(plan: ActivePlanId, founding: boolean) {
    const p = price(plan, founding);
    const key = `nimbus-${plan}-yearly-${founding ? 'founding' : 'regular'}-${p.total}`;
    const cached = this.planCache.get(key);
    if (cached) return cached;

    const existing = await this.rz<{ items: { id: string; notes?: Record<string, string> }[] }>('/plans?count=100');
    const found = existing.items.find((x) => x.notes?.key === key);
    const id =
      found?.id ??
      (
        await this.rz<{ id: string }>('/plans', 'POST', {
          period: 'yearly',
          interval: 1,
          item: {
            name: `Nimbus ${PLANS[plan].name} · yearly${founding ? ' (founding)' : ''}`,
            amount: p.total * 100,
            currency: 'INR',
            description: `₹${p.base} + 18% GST (₹${p.gst})`,
          },
          notes: { key, plan, founding: founding ? '1' : '0' },
        })
      ).id;
    this.planCache.set(key, id);
    return id;
  }

  async create(plan: ActivePlanId, userId: string, opts: { founding: boolean; waitlist?: boolean }) {
    return this.rz<RzSubscription>('/subscriptions', 'POST', {
      plan_id: await this.planId(plan, opts.founding),
      total_count: 10, // years
      customer_notify: 1,
      notes: { userId, plan, months: String(BILLING_MONTHS), ...(opts.founding && { founding: '1' }), ...(opts.waitlist && { waitlist: '1' }) },
    });
  }

  fetch = (id: string) => this.rz<RzSubscription>(`/subscriptions/${encodeURIComponent(id)}`);
  /** email / contact are what the buyer entered in Razorpay Checkout. */
  payment = (id: string) => this.rz<RzPayment & { email?: string; contact?: string }>(`/payments/${encodeURIComponent(id)}`);
  cancel = (id: string, atCycleEnd: boolean) => this.rz<RzSubscription>(`/subscriptions/${id}/cancel`, 'POST', { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });

  /** Switch the plan / price from the next renewal (downgrades, and founding → regular price after year one). */
  async changePlan(id: string, plan: ActivePlanId, founding = false) {
    return this.rz<RzSubscription>(`/subscriptions/${encodeURIComponent(id)}`, 'PATCH', { plan_id: await this.planId(plan, founding), schedule_change_at: 'cycle_end', customer_notify: 1 });
  }

  verifyCheckout(paymentId: string, subscriptionId: string, signature: string) {
    const expected = createHmac('sha256', this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET')).update(`${paymentId}|${subscriptionId}`).digest('hex');
    return safeEqual(expected, signature);
  }

  /* ---------- one-time plan purchases (Razorpay Orders — no mandate, no auto-renewal) ---------- */

  /** A single charge for one year of access. `amount` is in rupees (GST included). */
  createOrder(amountRupees: number, receipt: string, notes: Record<string, string>) {
    return this.rz<RzOrder>('/orders', 'POST', { amount: Math.round(amountRupees * 100), currency: 'INR', receipt: receipt.slice(0, 40), payment_capture: 1, notes });
  }

  fetchOrder = (id: string) => this.rz<RzOrder>(`/orders/${encodeURIComponent(id)}`);
  /** Null = Razorpay doesn't know it, or no longer shows it. */
  findOrder = (id: string) => this.fetchOrder(id).catch((e) => { if (e instanceof NotAtRazorpay) return null; throw e; });
  /** Every payment made since then, newest first. */
  async paymentsSince(from: Date): Promise<RzPayment[]> {
    const all: RzPayment[] = [], since = Math.max(Math.floor(from.getTime() / 1000), EARLIEST);
    for (let skip = 0; ; skip += 100) {
      const { items } = await this.rz<{ items: RzPayment[] }>(`/payments?count=100&skip=${skip}&from=${since}`);
      all.push(...items);
      if (items.length < 100) return all;
    }
  }
  webhooks = () => this.rz<{ items: RzWebhook[] }>('/webhooks?count=100').then((r) => r.items);
  orderPayments = (id: string) => this.rz<{ items: RzPayment[] }>(`/orders/${encodeURIComponent(id)}/payments`);
  /** Only needed if a payment stays "authorized" (auto-capture normally does this). */
  capture = (paymentId: string, amountPaise: number) => this.rz<RzPayment>(`/payments/${paymentId}/capture`, 'POST', { amount: amountPaise, currency: 'INR' });

  /** Checkout signature for orders: HMAC-SHA256(order_id + "|" + payment_id). */
  verifyOrderSignature(orderId: string, paymentId: string, signature: string) {
    const expected = createHmac('sha256', this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET')).update(`${orderId}|${paymentId}`).digest('hex');
    return safeEqual(expected, signature);
  }

  verifyWebhook(rawBody: Buffer, signature: string) {
    const secret = this.config.get<string>('RAZORPAY_WEBHOOK_SECRET');
    if (!secret) return false;
    return safeEqual(createHmac('sha256', secret).update(rawBody).digest('hex'), signature);
  }
}
