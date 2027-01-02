import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { GameInstall, GameLaunch, GameLauncher, Prisma } from '@prisma/client';
import { ActivityLog, type ActivityType, type NewActivity } from '../activity/activity-log.service';
import { COMPANIONS, launcherFrom, LAUNCHERS, storePage } from '../games/launch-links';
import { pixels, PLANS } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { retrying, type Tx } from '../prisma/sql';
import { AttemptsNote } from './attempts';
import { isInside, launchMessage, nextStep, reloadAnswer, storeStartedIt, tellsSignIn, type LaunchFacts } from './launch.rules';

/** What a machine is told. It checks every part against its own launcher's records before it does anything. */
/** After a session: is every launcher signed out? `left` names places, never what is in them. */
export type RigClean = { id: string; clean: boolean; left: string[] };

export type RigOrder =
  | { do: 'clean'; id: string }
  | {
      do: 'open';
      id: string;
      attempt: number;
      volume: string;
      launcher: GameLauncher;
      productId: string;
      namespace: string;
      appName: string;
      link: string;
      path: string;
    }
  /** the store's sign-in once more, with a new page. `n`: the how-manieth time, so that the same order does it once */
  | { do: 'reload'; id: string; attempt: number; n: number }
  | { do: 'close'; id: string };

type Row = GameLaunch & { install: GameInstall; session: { id: string; userId: string; regionId: string; gameSlug: string; status: string; runningAt: Date | null; connectedAt: Date | null; lastSeenAt: Date | null; awayNotedAt: Date | null; game: { title: string } } };
const withInstall = { install: true, session: { select: { id: true, userId: true, regionId: true, gameSlug: true, status: true, runningAt: true, connectedAt: true, lastSeenAt: true, awayNotedAt: true, game: { select: { title: true } } } } } as const satisfies Prisma.GameLaunchInclude;

/** The machine was told and never answered: tell it again. It knows the order by its id and doesn't open the game twice. */
const SILENT_MS = 30_000;
const MOST_TRIES = 10;
/** The player's page says it is there every 10 seconds. */
const AWAY_S = 15;

const EVENTS: Partial<Record<string, ActivityType>> = { sign_in: 'launch.sign_in', running: 'launch.running', closed: 'launch.closed', failed: 'launch.failed' };

const seconds = (from: Date | null, to: Date) => (from ? Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000)) : 0);

/**
 * Opens the chosen game on the machine of a session, and keeps what was asked for and what really started.
 *
 *   pick()     for a new session: which installed copy to use. The browser only says which game and launcher.
 *   sync()     called by the machine every few seconds: it says what it sees and gets its orders
 *   view()     what the player sees
 *
 * The game is opened once the player has a picture. Paid time starts when the store has started it (`ownedAt`), see
 * SessionsService.startClocks.
 */
@Injectable()
export class LaunchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
  ) {
    this.attempts = new AttemptsNote(prisma, events);
  }
  private readonly attempts: AttemptsNote;

  /** Which installed copy a new session gets, on the library its machine has. Null = no library is known yet. */
  async pick(tx: Tx, gameSlug: string, rigName: string, wanted?: string): Promise<{ id: string; launcher: string } | null> {
    const [install] = await tx.$queryRaw<{ id: string | null; launcher: GameLauncher | null }[]>`
      SELECT i."id", i."launcher"::text AS "launcher" FROM (SELECT 1 FROM "GameVolume" LIMIT 1) known LEFT JOIN "GameInstall" i
        ON i."gameSlug" = ${gameSlug} AND i."status" = 'ready'
        -- a machine that never reported a library is taken to have them all
        AND (EXISTS (SELECT 1 FROM "GameVolumeMount" m WHERE m."rigName" = ${rigName} AND m."volumeId" = i."volumeId") OR NOT EXISTS (SELECT 1 FROM "GameVolumeMount" m WHERE m."rigName" = ${rigName}))
      ORDER BY (i."launcher"::text = ${launcherFrom(wanted) ?? ''}) DESC, (i."lastLaunchedAt" IS NULL), cardinality(i."needs"), i."launcher" LIMIT 1`;
    if (!install) return null;
    if (!install.id || !install.launcher) throw new ConflictException({ code: 'GAME_NOT_READY', message: "This game can't be started right now. Please pick another one." });
    return { id: install.id, launcher: LAUNCHERS[install.launcher].name };
  }

  /** What a machine that has just started needs to know: its own address, and the ids of the installed games at their stores. */
  async setup(vm: string, ip?: string) {
    // a PC in the cluster has a new address after every start
    if (ip) await this.prisma.$executeRaw`UPDATE "Rig" SET "publicIp" = ${ip}, "updatedAt" = clock_timestamp() WHERE "name" = ${vm} AND "provider" = 'managed' AND "publicIp" IS DISTINCT FROM ${ip}`;
    const rig = await this.prisma.rig.findUnique({ where: { name: vm }, select: { publicIp: true, tier: true } });
    if (!rig) throw new NotFoundException(`${vm} is not one of our machines`);
    const games = await this.prisma.gameInstall.findMany({
      where: { launcher: { in: ['epic', 'ubisoft'] }, status: { not: 'missing' } },
      select: { launcher: true, title: true, path: true, namespace: true, productId: true, appName: true, version: true, sizeBytes: true },
      orderBy: [{ launcher: 'asc' }, { path: 'asc' }, { productId: 'asc' }],
    });
    const of = (launcher: GameLauncher) => games.filter((g) => g.launcher === launcher).map(({ launcher: _, sizeBytes, ...g }) => ({ ...g, sizeBytes: String(sizeBytes ?? 0) }));
    // the most this PC ever shows, whoever plays on it; the player's own plan is in their pass. `now`: for its clock
    return { now: Date.now(), publicIp: rig.publicIp, picture: { ...pixels(PLANS[rig.tier].maxResolution), fps: PLANS[rig.tier].maxFps }, epic: of('epic'), ubisoft: of('ubisoft') };
  }

  /** The same question for many machines at once. Only those with something to do are in the answer; most of them are empty. */
  async syncMany(vms: string[]): Promise<Record<string, { order: RigOrder | null; watch: string | null }>> {
    const due = await this.prisma.$queryRaw<{ name: string }[]>`
      SELECT "rigName" AS name FROM "GameLaunch" WHERE "cleanedAt" IS NULL AND "rigName" = ANY(${vms}::text[])
      UNION SELECT "name" FROM "Rig" WHERE "status" = 'releasing' AND "name" = ANY(${vms}::text[])`;
    return Object.fromEntries(await Promise.all(due.map(async ({ name }) => [name, await this.sync(name, null)] as const)));
  }

  /** When a game last came to or left the library. A PC that was started before that doesn't see it. */
  async libraryChangedAt() {
    const [r] = await this.prisma.$queryRaw<{ at: Date | null }[]>`SELECT max(GREATEST("firstSeenAt", "missingSince")) AS at FROM "GameInstall"`;
    return r.at;
  }

  /** One exchange with a machine: its facts in, its next order out. */
  async sync(vm: string, facts: LaunchFacts | null, clean: RigClean | null = null): Promise<{ order: RigOrder | null; watch: string | null }> {
    const answer = await this.exchange(vm, facts, clean);
    // the store or the game was closed: the session ends now, not when somebody looks the next time
    if (answer.closed) this.closed();
    // what the player tried there, also when it is the last thing we hear of a session. After everything else, and it never fails
    if (facts) await this.attempts.note(vm, facts);
    return { order: answer.order, watch: answer.watch };
  }
  /** Called when a launch was closed. The sessions listen (PlayWorkerService). */
  closed: () => void = () => {};

  private exchange(vm: string, facts: LaunchFacts | null, clean: RigClean | null): Promise<{ order: RigOrder | null; watch: string | null; closed?: boolean }> {
    return retrying(() =>
      this.prisma.$transaction(async (tx) => {
        // the database's clock, and only once it's our turn: API servers may be a little apart
        const [{ n, now }] = await tx.$queryRaw<{ n: number; now: Date }[]>`
          WITH mine AS (SELECT 1 FROM "GameLaunch" WHERE "rigName" = ${vm} AND "cleanedAt" IS NULL ORDER BY "id" FOR NO KEY UPDATE)
          SELECT (SELECT count(*) FROM mine)::int AS n, clock_timestamp()::timestamptz(3) AS now`;
        if (!n) return this.wash(tx, vm, clean);
        const open = await tx.gameLaunch.findMany({ where: { rigName: vm, cleanedAt: null }, include: withInstall, orderBy: { requestedAt: 'asc' } });
        for (const l of open) {
          const live = l.session.status === 'running' || l.session.status === 'starting';
          if (!live) {
            // over. Whatever was opened for it has to be closed before the next player's game is opened
            if (!l.openedAt || (facts?.id === l.id && facts.cleaned)) {
              await tx.gameLaunch.update({ where: { id: l.id }, data: { cleanedAt: now } });
              continue;
            }
            return { order: { do: 'close', id: l.id }, watch: null };
          }
          // the store's sign-in is opened while their picture is still connecting: that saves them the wait, and nothing of the
          // game starts before someone signs in. A page that never comes ends the session, and that closes it again
          if (l.state === 'queued') return l.session.connectedAt || (tellsSignIn(l.install.launcher) && seconds(l.requestedAt, now) < 60) ? { order: await this.hand(tx, l, now), watch: l.id } : { order: null, watch: null };
          if (facts?.id === l.id && facts.attempt === l.attempt) return this.learn(tx, l, facts, now);
          if (reloadDue(l)) return { order: reload(l), watch: l.id };
          const silent = l.state === 'opening' && seconds(l.reportedAt ?? l.openedAt, now) * 1000 >= SILENT_MS;
          return { order: silent ? order(l) : null, watch: l.id };
        }
        return this.wash(tx, vm, clean);
      }),
    );
  }

  /**
   * A machine that isn't shut down between players stays "releasing" until it says that every launcher on it is signed
   * out. Nobody gets it before that; if it never says so, it stays closed and a person has to look.
   */
  private async wash(tx: Tx, vm: string, said: RigClean | null): Promise<{ order: RigOrder | null; watch: null }> {
    const [rig] = await tx.$queryRaw<{ regionId: string; note: string | null; last: string | null }[]>`
      SELECT r."regionId", r."note", (SELECT s."id" FROM "PlaySession" s WHERE s."vmName" = r."name" ORDER BY s."startedAt" DESC LIMIT 1) AS last
      FROM "Rig" r WHERE r."name" = ${vm} AND r."provider" IN ('managed', 'fixed') AND r."status" = 'releasing' FOR NO KEY UPDATE OF r`;
    if (!rig) return { order: null, watch: null };
    const id = rig.last ?? 'first';
    if (said?.id !== id) return { order: { do: 'clean', id }, watch: null };
    if (said.clean && !said.left.length) {
      await tx.$executeRaw`
        UPDATE "Rig" SET "status" = (CASE WHEN "retryAt" > clock_timestamp() THEN 'offline' ELSE 'free' END)::"RigStatus", "note" = NULL, "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
        WHERE "name" = ${vm} AND "status" = 'releasing'`;
      return { order: null, watch: null };
    }
    const note = `not signed out: ${said.left.join('; ') || 'unknown'}`.slice(0, 300);
    if (note !== rig.note) {
      await tx.$executeRaw`UPDATE "Rig" SET "note" = ${note}, "updatedAt" = clock_timestamp() WHERE "name" = ${vm}`;
      await this.events.add(tx, [{ type: 'rig.not_clean', userId: null, regionId: rig.regionId, rigName: vm, reason: 'sign_ins_left', data: { left: said.left.join('; ').slice(0, 1000) } }]);
    }
    return { order: null, watch: null };
  }

  private async hand(tx: Tx, l: Row, now: Date): Promise<RigOrder> {
    await tx.gameLaunch.update({ where: { id: l.id }, data: { state: 'opening', openedAt: l.openedAt ?? now, reportedAt: now, signInSince: null } });
    await this.events.add(tx, [this.event('launch.opened', l, { attempt: l.attempt })]);
    return order(l);
  }

  private async learn(tx: Tx, l: Row, said: LaunchFacts, now: Date): Promise<{ order: RigOrder | null; watch: string | null; closed?: boolean }> {
    // the machine looks into the game's folder; that what it found really lies there is checked here once more
    const own = isInside(said.program, l.install.path);
    const stranger = own ? null : (said.program ?? said.other ?? null);
    const other = stranger ? await this.whose(tx, l.install.volumeId, stranger) : null;
    const f: LaunchFacts = { ...said, program: own ? said.program : null, other: other && stranger };
    const stopped = [...new Set(f.blocked ?? [])].slice(0, 10);
    if (stopped.length) {
      const titles = await Promise.all(stopped.map(async (p) => (await this.whose(tx, l.install.volumeId, p))?.title ?? p.split('\\').pop()!));
      await tx.gameLaunch.update({ where: { id: l.id }, data: { blocked: { increment: stopped.length }, blockedTitle: titles.at(-1)!.slice(0, 200) } });
      await this.events.add(tx, stopped.map((program, i) => this.event('launch.blocked', l, { attempt: l.attempt, program: program.slice(0, 500), title: titles[i] }, isInside(program, l.install.path) ? 'past_its_launcher' : 'other_game')));
    }
    const broken = [...new Set(f.broken ?? [])].slice(0, 10);
    if (broken.length && !l.brokenAt) {
      const why = broken.join(', ').slice(0, 300);
      await tx.gameLaunch.update({ where: { id: l.id }, data: { brokenAt: now, brokenWhy: why } });
      await this.events.add(tx, [this.event('seat.broken', l, { attempt: l.attempt, why }, 'lock_broken')]);
    }
    await this.remember(tx, l, f);
    // the player opened it by hand after all: that counts. Anything else is over until they try again
    if ((l.state === 'failed' || l.state === 'closed') && !f.program) return { order: null, watch: l.id };

    // signing in is the player's time, not the game's
    // it is counted from when it began, not added up look by look: rounded parts made four minutes out of five. The store that is
    // being loaded again is still the sign-in: that gives no more time
    const loading = !!l.reloadAskedAt && !!l.signInSince && f.signedIn !== true && !f.program && (reloadDue(l) || seconds(l.reloadAskedAt, now) < 30);
    const signing = loading || (f.signedIn === false && f.launcherUp === true && !f.program);
    const signInSeconds = l.signInSeconds + (l.signInSince ? seconds(l.signInSince, now) : 0);
    const step = nextStep({ state: l.state, attempt: l.attempt, needs: l.install.needs[0] ?? null, openedSeconds: seconds(l.reopenedAt ?? l.openedAt, now), signInSeconds, there: !l.session.awayNotedAt && seconds(l.session.lastSeenAt ?? now, now) < AWAY_S, tells: tellsSignIn(l.install.launcher) }, f);
    const program = f.program ?? l.program;
    const first = step.state === 'running' && !l.runningAt;
    await tx.gameLaunch.update({
      where: { id: l.id },
      data: {
        state: step.again ? 'queued' : step.state,
        reason: step.reason ?? null,
        reportedAt: now,
        asks: step.state === 'starting' ? (f.asks ?? null) : null,
        program: program?.slice(0, 500),
        ...(signing ? { signInSince: l.signInSince ?? now } : { signInSeconds, signInSince: null }),
        ...(typeof f.reloads === 'number' && { reloadsDone: f.reloads }),
        ...(step.reason === 'other_game' && { otherProgram: f.other!.slice(0, 500), otherTitle: other!.title }),
        ...(step.again && { attempt: l.attempt + 1, reopenedAt: now, signInSeconds: 0 }),
        ...(first && { runningAt: now }),
        ...(f.signedIn === true && !l.signedInAt && { signedInAt: now }),
        ...(storeStartedIt(f) && !l.ownedAt && { ownedAt: now }),
        ...((f.owned === true || storeStartedIt(f)) && !l.verifiedAt && { verifiedAt: now }),
        ...(f.owned === false && { verifiedAt: null }),
        ...(step.state === 'closed' && { closedAt: now }),
      },
    });
    if (first) await tx.gameInstall.update({ where: { id: l.installId }, data: { lastLaunchedAt: now, seenProgram: program?.slice(0, 500) } });
    const type = step.state !== l.state ? EVENTS[step.state] : undefined;
    if (type) {
      const ran = { program: program ?? null, expected: l.install.program, ...(step.reason === 'other_game' && { ranInstead: f.other!, ranInsteadTitle: other!.title }) };
      await this.events.add(tx, [this.event(type, l, { attempt: l.attempt, seconds: seconds(l.openedAt, now), ...ran }, step.reason)]);
    }
    // asked for while the sign-in was open, and it still is
    const again = reloadDue(l) && (f.reloads ?? 0) < l.reloadsAsked && step.state === 'sign_in' && f.signedIn === false;
    return { order: again ? reload(l) : null, watch: l.id, closed: step.state === 'closed' };
  }

  /** What the store's launcher said about the signed-in account. Next time the website knows before a machine is started. */
  private async remember(tx: Tx, l: Row, f: LaunchFacts) {
    const { launcher } = l.install, { userId } = l.session;
    const mine = f.owned === true || storeStartedIt(f) ? [l.install.productId] : [];
    if (f.library && !l.libraryAt) {
      // the whole list: anything from before that isn't in it any more goes
      await tx.$executeRaw`DELETE FROM "OwnershipCheck" WHERE "userId" = ${userId} AND "launcher" = ${launcher}::"GameLauncher" AND "how" = 'launcher' AND NOT ("productId" = ANY(${f.library}))`;
      await tx.$executeRaw`INSERT INTO "StoreVisit" ("userId", "launcher", "at") VALUES (${userId}, ${launcher}::"GameLauncher", clock_timestamp()) ON CONFLICT ("userId", "launcher") DO UPDATE SET "at" = EXCLUDED."at"`;
      await tx.gameLaunch.update({ where: { id: l.id }, data: { libraryAt: new Date() } });
      mine.push(...f.library);
    }
    if (f.owns?.length && !l.libraryAt) {
      await tx.gameLaunch.update({ where: { id: l.id }, data: { libraryAt: new Date() } });
      mine.push(...f.owns);
    }
    if (f.owned === false) await tx.$executeRaw`DELETE FROM "OwnershipCheck" WHERE "userId" = ${userId} AND "launcher" = ${launcher}::"GameLauncher" AND "productId" = ${l.install.productId} AND "how" = 'launcher'`;
    else if (mine.length && (!l.ownedAt || ((f.library || f.owns) && !l.libraryAt)))
      await tx.$executeRaw`
        INSERT INTO "OwnershipCheck" ("userId", "launcher", "productId", "how", "checkedAt") SELECT ${userId}, ${launcher}::"GameLauncher", p, 'launcher', clock_timestamp() FROM (SELECT DISTINCT unnest(${mine}::text[]) AS p) x
        ON CONFLICT ("userId", "launcher", "productId") DO UPDATE SET "checkedAt" = EXCLUDED."checkedAt" WHERE "OwnershipCheck"."how" = 'launcher'`;
  }

  /** The installed copy a program belongs to: the one with the longest folder that holds it. */
  private async whose(tx: Tx, volumeId: string, program: string) {
    const all = await tx.gameInstall.findMany({ where: { volumeId, kind: { in: ['game', 'demo'] } }, select: { path: true, title: true, game: { select: { title: true } } } });
    const [best] = all.filter((i) => isInside(program, i.path)).sort((x, y) => y.path.length - x.path.length);
    return best ? { title: best.game?.title ?? best.title } : null;
  }

  private event(type: ActivityType, l: Row, data: NonNullable<NewActivity['data']>, reason?: string): NewActivity {
    const s = l.session;
    return { type, userId: s.userId, regionId: s.regionId, sessionId: s.id, rigName: l.rigName, gameSlug: s.gameSlug, reason, data: { asked: l.install.title, launcher: l.install.launcher, ...data } };
  }

  /** For the player's page. Null = this session has no game to open (no library, or an older session). */
  async view(sessionId: string, db: Tx = this.prisma) {
    const l = await db.gameLaunch.findUnique({ where: { sessionId }, include: withInstall });
    if (!l) return null;
    const { name } = LAUNCHERS[l.install.launcher];
    return {
      state: l.state,
      launcher: { id: l.install.launcher, name },
      needs: l.install.needs.map((n) => COMPANIONS[n]).filter((n) => n !== name),
      message: launchMessage(l.state, l.reason, name, l.session.game.title, l.otherTitle, tellsSignIn(l.install.launcher), l.asks, !!l.verifiedAt, l.install.needs.map((n) => COMPANIONS[n]).find((n) => n && n !== name)),
      /** the store waits for an answer in its window */
      asks: l.state === 'starting' && (l.asks === 'agreement' || l.asks === 'question' || l.asks === 'account'),
      /** what it waits for is a sign-in to a second store: only then the player has something to type */
      signIn: l.state === 'starting' && l.asks === 'account',
      /** the game's own program is there: the store's part is over */
      started: !!l.program && (l.state === 'starting' || l.state === 'running'),
      /** false = this launcher doesn't say whether someone is signed in; the player has to look */
      signInKnown: tellsSignIn(l.install.launcher),
      canRetry: l.state === 'failed' && l.attempt < MOST_TRIES && l.reason !== 'refused' && l.reason !== 'not_clean' && l.reason !== 'not_owned',
      attempt: l.attempt,
      /** other games that were stopped in this session, and the last one's title */
      blocked: l.blocked,
      blockedTitle: l.blockedTitle,
      /** the store has said yes: the account that signed in owns the game */
      verified: !!l.verifiedAt,
      /** where the store sells it, for an account that doesn't own it */
      storeUrl: storePage(l.install.launcher, l.install.productId, l.session.game.title),
      /** nothing is counted before the store has started the game */
      free: !l.session.runningAt,
      /** the store's own sign-in is open, and can be loaded again right now (POST /sessions/:id/reload-store) */
      canReload: l.session.status === 'running' && reloadAnswer(l, since(l.reloadAskedAt)) === 'yes',
    };
  }

  /**
   * "Load the sign-in again": Epic tells people to refresh its page, and there is no other way to do that in our window. The same
   * session, the same five minutes. The PC does it at its next question, which is within three seconds.
   */
  async reloadStore(userId: string, sessionId: string) {
    const s = await this.prisma.playSession.findUnique({ where: { id: sessionId }, select: { userId: true } });
    if (!s || s.userId !== userId) throw new NotFoundException('Session not found');
    await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        // the same lock as the PC's reports: nobody signs in between the look and the order
        const [l] = await tx.$queryRaw<{ id: string; state: GameLaunch['state']; reloadsAsked: number; reloadsDone: number | null; signedInAt: Date | null; ago: number | null; attempt: number; rigName: string; launcher: string; title: string; gameSlug: string; regionId: string; live: boolean }[]>`
          SELECT l."id", l."state"::text AS state, l."reloadsAsked", l."reloadsDone", l."signedInAt", extract(epoch FROM clock_timestamp() - l."reloadAskedAt")::float8 AS ago, l."attempt", l."rigName", i."launcher"::text AS launcher, i."title", s."gameSlug", s."regionId", s."status" = 'running' AS live
          FROM "GameLaunch" l JOIN "PlaySession" s ON s."id" = l."sessionId" JOIN "GameInstall" i ON i."id" = l."installId" WHERE l."sessionId" = ${sessionId} FOR NO KEY UPDATE OF l`;
        const answer = l?.live ? reloadAnswer(l, l.ago) : 'not_now';
        if (answer === 'not_now') throw new ConflictException({ code: 'NOT_NOW', message: "There is no sign-in open that could be loaded again." });
        if (answer === 'too_soon') throw new ConflictException({ code: 'TOO_SOON', message: 'It was loaded a moment ago. Please wait a few seconds.' });
        await tx.$executeRaw`UPDATE "GameLaunch" SET "reloadsAsked" = "reloadsDone" + 1, "reloadAskedAt" = clock_timestamp(), "updatedAt" = clock_timestamp() WHERE "id" = ${l.id}`;
        await this.events.add(tx, [{ type: 'launch.reloaded', userId, regionId: l.regionId, sessionId, rigName: l.rigName, gameSlug: l.gameSlug, data: { asked: l.title, launcher: l.launcher, attempt: l.attempt, times: l.reloadsDone! + 1 } }]);
      }),
    );
    return this.view(sessionId);
  }

  /** "Try again": the same copy once more. Pressing it twice opens it once. */
  async retry(userId: string, sessionId: string) {
    const s = await this.prisma.playSession.findUnique({ where: { id: sessionId }, select: { userId: true } });
    if (!s || s.userId !== userId) throw new NotFoundException('Session not found');
    await this.prisma.$executeRaw`
      UPDATE "GameLaunch" l SET "state" = 'queued', "reason" = NULL, "attempt" = l."attempt" + 1, "reopenedAt" = now(), "signInSeconds" = 0, "signInSince" = NULL, "updatedAt" = now()
      FROM "PlaySession" s WHERE s."id" = l."sessionId" AND l."sessionId" = ${sessionId} AND s."status" = 'running' AND l."state" IN ('failed', 'closed') AND l."attempt" < ${MOST_TRIES}`;
    return this.view(sessionId);
  }
}

const since = (at: Date | null) => (at ? (Date.now() - at.getTime()) / 1000 : null);
/** The player asked for the sign-in once more, this PC hasn't done it yet, and the sign-in is still there to be loaded again. */
const reloadDue = (l: Row) => l.reloadsDone !== null && l.reloadsDone < l.reloadsAsked && l.state === 'sign_in' && !l.signedInAt;
const reload = (l: Row): RigOrder => ({ do: 'reload', id: l.id, attempt: l.attempt, n: l.reloadsAsked });

const order = (l: Row): RigOrder => ({
  do: 'open',
  id: l.id,
  attempt: l.attempt,
  volume: l.install.volumeId,
  launcher: l.install.launcher,
  productId: l.install.productId,
  namespace: l.install.namespace,
  appName: l.install.appName,
  link: l.install.launchLink!,
  path: l.install.path,
});
