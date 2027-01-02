import type { Subscription, TrialPass, WaitlistEntry } from '@prisma/client';

/**
 * What the website reads from the Clerk account (publicMetadata) to decide which pages somebody may open. Our tables are the
 * truth; these are copies of them, made when something changes and compared again and again (ClerkComparison).
 */
const unix = (d: Date | null | undefined) => (d ? Math.floor(d.getTime() / 1000) : null);

// null takes a field away at Clerk; one that is only left out would stay as it was
export const planMark = (s: Pick<Subscription, 'razorpaySubscriptionId' | 'plan' | 'months' | 'status' | 'currentEnd' | 'pendingPlan' | 'cancelAtEnd'>) => ({
  subscriptionId: s.razorpaySubscriptionId,
  plan: s.plan,
  months: s.months,
  status: s.status,
  currentEnd: unix(s.currentEnd),
  pendingPlan: s.pendingPlan ?? null,
  cancelAtEnd: s.cancelAtEnd,
});
export const waitlistMark = (e: Pick<WaitlistEntry, 'position' | 'status'> & { approvedAt?: Date | null }) => ({ position: e.position, status: e.status, approvedAt: unix(e.approvedAt) });
export const trialMark = (p: Pick<TrialPass, 'status' | 'minutes' | 'expiresAt'>) => ({ status: p.status, minutes: p.minutes, expiresAt: unix(p.expiresAt) });

/** Does the copy say what it should? Fields we don't write don't matter; one that is missing and one that is empty are the same. */
export const sameMark = (copy: unknown, truth: Record<string, unknown>) => Object.entries(truth).every(([k, v]) => ((copy as Record<string, unknown> | undefined)?.[k] ?? null) === (v ?? null));
