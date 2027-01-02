import { Injectable, OnModuleInit } from '@nestjs/common';
import { ActivityLog } from '../activity/activity-log.service';
import { ClerkService } from '../auth/auth';
import { Inbox, type Letter } from '../outside/inbox.service';
import { ServiceChecks, tail, type Difference, type Found, type Look } from '../outside/service-checks';
import { within } from '../outside/within';
import { PrismaService } from '../prisma/prisma.service';
import { planMark, sameMark, trialMark, waitlistMark } from './marks';
import { UsersService } from './users.service';

const EVERY_MS = 30 * 60_000;
/** Signed up a moment ago: their message, or their first visit, is still on its way. */
const ON_ITS_WAY_MS = 3 * 60_000;

/**
 * Keeps our list of players the same as Clerk's.
 *   messages    Clerk tells us that an account is new, changed or gone. Messages can be late, double or out of order, so each
 *               one only makes us look at that account; what we take over is what Clerk says then
 *   comparison  every half hour both lists side by side, for the messages that never came
 * Nobody gets a mail because of any of this.
 */
@Injectable()
export class ClerkMessages implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clerk: ClerkService,
    private readonly users: UsersService,
    private readonly events: ActivityLog,
    private readonly inbox: Inbox,
    private readonly checks: ServiceChecks,
  ) {}

  onModuleInit() {
    this.inbox.on('clerk', (l) => this.message(l));
    this.checks.every('clerk', EVERY_MS, (l) => this.compare(l));
  }

  async message({ event, payload }: Pick<Letter, 'event' | 'payload'>): Promise<string> {
    const { id, userId, at } = payload as { id?: string; userId?: string; at?: number };
    if (event === 'session.created' && userId) {
      await this.users.ensure(userId); // at sign-up this notice can be the first one
      await this.events.record([{ type: 'auth.login', userId, sourceId: `login:${id}`, data: { signedInAt: at ? new Date(at).toISOString() : null } }]);
      return 'login noted';
    }
    if (!id || !['user.created', 'user.updated', 'user.deleted'].includes(event)) return 'nothing for us';
    const account = await this.clerk.find(id);
    if (event === 'user.deleted') {
      if (account) return 'the account is still there: nothing done';
      const { count } = await this.users.remove(id);
      return count ? 'account gone, removed here too' : 'account gone, was not here';
    }
    if (!account) return 'no such account any more: nothing done';
    await this.users.upsertFromClerk(account);
    return 'taken over';
  }

  async compare({ first }: Look): Promise<Found> {
    const accounts = await this.clerk.everyone();
    const rows = await this.prisma.user.findMany({
      select: { id: true, email: true, name: true, username: true, imageUrl: true, subscription: true, waitlist: true, trials: { orderBy: { purchasedAt: 'desc' }, take: 1 } },
    });
    const ours = new Map(rows.map((r) => [r.id, r])), theirs = new Set(accounts.map((a) => a.id)), open: Difference[] = [];
    let repaired = 0;
    const fix = async (d: Difference, work: () => Promise<unknown>) => {
      if (first) return void open.push(d); // only tell
      await work();
      repaired++;
    };
    for (const a of accounts) {
      const row = ours.get(a.id), at = new Date(a.createdAt).toISOString().slice(0, 16) + 'Z';
      if (!row) {
        if (Date.now() - a.createdAt > ON_ITS_WAY_MS) await fix({ kind: 'missing_here', id: tail(a.id), at }, () => this.users.upsertFromClerk(a));
        continue;
      }
      if (!this.users.isCurrent(a, row)) await fix({ kind: 'changed', id: tail(a.id) }, () => this.users.upsertFromClerk(a));
      // what the website goes by; a copy that couldn't be made when somebody paid is made now
      const marks = {
        ...(row.subscription && { subscription: planMark(row.subscription) }),
        ...(row.waitlist && row.waitlist.status !== 'failed' && { waitlist: waitlistMark(row.waitlist) }),
        ...(row.trials[0] && { trial: trialMark(row.trials[0]) }),
      };
      const stale = Object.entries(marks).filter(([k, v]) => !sameMark((a.publicMetadata as Record<string, unknown>)?.[k], v));
      if (stale.length) await fix({ kind: 'website_copy', id: tail(a.id), note: stale.map(([k]) => k).join(', ') }, () => within(10_000, this.clerk.client.users.updateUserMetadata(a.id, { publicMetadata: Object.fromEntries(stale) }), 'no answer from Clerk'));
    }
    // never deleted because of a list: a person decides
    for (const r of rows) if (!theirs.has(r.id) && !(await this.clerk.find(r.id))) open.push({ kind: 'gone_at_clerk', id: tail(r.id) });
    return { checked: accounts.length, repaired, open, also: { accounts: accounts.length, players: rows.length } };
  }
}
