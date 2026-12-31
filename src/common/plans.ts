import { PlanId } from '@prisma/client';

/** hoursPerMonth: gaming hours included each calendar month (IST), usable any time within that month. */
type PlanInfo = { name: string; queuePriority: number; maxResolution: string; maxFps: number; hoursPerMonth: number };

/** Keep in sync with the website's lib/plans.ts. Only ACTIVE_PLANS can be bought; the rest are retired. */
export const PLANS: Record<PlanId, PlanInfo> = {
  standard: { name: 'Standard', queuePriority: 0, maxResolution: '1080p', maxFps: 60, hoursPerMonth: 100 },
  performance: { name: 'Performance', queuePriority: 20, maxResolution: '2160p', maxFps: 240, hoursPerMonth: 100 },
  // ₹99 trial pass: one 10-minute session (not monthly hours — see TRIAL)
  trial: { name: 'Trial', queuePriority: 0, maxResolution: '1080p', maxFps: 60, hoursPerMonth: 0 },
  // retired
  basic: { name: 'Basic', queuePriority: 0, maxResolution: '1080p', maxFps: 60, hoursPerMonth: 100 },
  pro: { name: 'Pro', queuePriority: 10, maxResolution: '1440p', maxFps: 120, hoursPerMonth: 100 },
  premium: { name: 'Premium', queuePriority: 20, maxResolution: '2160p', maxFps: 120, hoursPerMonth: 100 },
  ultimate: { name: 'Ultimate', queuePriority: 30, maxResolution: '2160p', maxFps: 240, hoursPerMonth: 100 },
};

export const ACTIVE_PLANS = ['standard', 'performance'] as const satisfies readonly PlanId[];
export type ActivePlanId = (typeof ACTIVE_PLANS)[number];
export const isActivePlan = (p: unknown): p is ActivePlanId => ACTIVE_PLANS.includes(p as ActivePlanId);

/** Yearly prices in rupees before GST. Founding = the first FOUNDING_LIMIT paying customers, for their first year. */
export const PRICES: Record<ActivePlanId, { founding: number; regular: number }> = {
  standard: { founding: 3999, regular: 4999 },
  performance: { founding: 7499, regular: 9499 },
};
export const GST_RATE = 0.18;
export const FOUNDING_LIMIT = Number(process.env.FOUNDING_LIMIT ?? 2000);

/** Price breakdown for one yearly cycle (rupees). `total` is what Razorpay charges. */
export function price(plan: ActivePlanId, founding: boolean) {
  const base = PRICES[plan][founding ? 'founding' : 'regular'];
  const gst = Math.round(base * GST_RATE * 100) / 100;
  return { base, gst, total: Math.round(base + gst) };
}

/** Plans compare by what they unlock; retired plans map onto the current two. */
const RANK: Record<PlanId, number> = { basic: 0, standard: 0, trial: 0, pro: 1, premium: 1, ultimate: 1, performance: 1 };

/** ₹99 trial pack: one session of `minutes`, Standard-tier games, usable within `validDays`, served by its own queue. */
export const TRIAL = {
  priceTotal: Number(process.env.TRIAL_PRICE ?? 99), // rupees, GST included
  minutes: Number(process.env.TRIAL_MINUTES ?? 10),
  validDays: Number(process.env.TRIAL_VALID_DAYS ?? 30),
  /** at most this many trial sessions at once, so trials never crowd out paying players */
  maxConcurrent: Number(process.env.TRIAL_MAX_CONCURRENT ?? 2),
};

/** Trial price split into taxable value + GST (the ₹99 is GST-inclusive). */
export function trialPrice() {
  const total = TRIAL.priceTotal;
  const base = Math.round((total / (1 + GST_RATE)) * 100) / 100;
  return { base, gst: Math.round((total - base) * 100) / 100, total };
}
export const tier = (p: PlanId) => RANK[p];

/** Standard and trial players take turns per game: one of them waits while someone else plays it. Performance never waits for a game. */
export const takesTurnsPerGame = (plan: PlanId) => RANK[plan] < 1;
export const TURN_PLANS = (Object.keys(RANK) as PlanId[]).filter(takesTurnsPerGame);
/** The rule above can be switched off (ONE_PLAYER_PER_GAME=false). Read when a service is created, after Vault has loaded. */
export const onePlayerPerGame = (env: NodeJS.ProcessEnv = process.env) => !/^(false|0|off|no)$/i.test(env.ONE_PLAYER_PER_GAME?.trim() ?? '');

/** May this plan choose its own picture? Standard and the trial play at one fixed size and frame rate; Performance chooses. */
export const choosesPicture = (plan: PlanId) => RANK[plan] >= 1;

/** The frame rate a session starts with: the plan's own, or what the player asked for when their plan may choose. */
export const startFps = (asked: number | undefined, plan: PlanId) => (choosesPicture(plan) ? Math.min(asked ?? PLANS[plan].maxFps, PLANS[plan].maxFps) : PLANS[plan].maxFps);

/** "1080p" as the display knows it. */
export const pixels = (resolution: string) => {
  const height = parseInt(resolution, 10);
  return { width: Math.round((height * 16) / 9 / 2) * 2, height };
};

/** The resolution a session starts with: what the player asked for ("1440p"), never above the plan. Fixed when the plan doesn't choose. */
export function startResolution(asked: string | undefined, plan: PlanId) {
  const max = PLANS[plan].maxResolution;
  if (!choosesPicture(plan)) return max;
  const lines = /^\d{3,4}p?$/.test(asked ?? '') ? parseInt(asked!, 10) : 0;
  return lines >= 360 && lines <= parseInt(max, 10) ? `${lines}p` : max;
}

/** The current plan equivalent of any plan id (e.g. a game that needed "pro" now needs Performance). */
export const current = (p: PlanId): ActivePlanId => (RANK[p] >= 1 ? 'performance' : 'standard');

/** VM pool tier labels, lowest first. */
export const PLAN_ORDER: PlanId[] = ['basic', 'standard', 'trial', 'pro', 'performance', 'premium', 'ultimate'];

/** Only yearly billing is sold now; older subscriptions may still have 1/3/6 months. */
export const BILLING_MONTHS = 12;
export type Months = 1 | 3 | 6 | 12;
export const isMonths = (m: unknown): m is Months => m === 1 || m === 3 || m === 6 || m === 12;

/** Only a paid cycle grants play (see activePlan). */
const UNPAID = new Set(['created', 'authenticated', 'halted', 'expired']);

/**
 * Only a paid cycle grants play: Razorpay "active", or a cancelled / renewal-pending subscription
 * whose already-paid cycle (currentEnd) hasn't run out yet.
 */
export function activePlan(sub: { plan: PlanId; status: string; currentEnd: Date | null } | null | undefined): PlanId | null {
  if (!sub || UNPAID.has(sub.status)) return null;
  // one-time plans stay "active" but end on currentEnd; subscriptions keep currentEnd moving on each renewal
  if (sub.status === 'active') return !sub.currentEnd || sub.currentEnd.getTime() > Date.now() ? sub.plan : null;
  if (sub.currentEnd && sub.currentEnd.getTime() > Date.now()) return sub.plan;
  return null;
}
