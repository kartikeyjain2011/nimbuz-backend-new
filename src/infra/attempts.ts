import { Logger } from '@nestjs/common';
import type { ActivityLog, NewActivity } from '../activity/activity-log.service';
import type { PrismaService } from '../prisma/prisma.service';
import { retrying, type Tx } from '../prisma/sql';
import { inWords, meaning, readAttempts, type Attempts, type Meaning } from './attempts.rules';
import type { LaunchFacts } from './launch.rules';

/** So many different programs of a kind get a line of their own per session; all further ones share one. Nobody can flood the log, and
 *  ordinary events can't use up the room of the serious ones. */
export const LINES = { tamper: 10, rig: 10 } as const;
/** The line for all further ones. The PC never names this place, so no program can be taken for it. */
const MORE = { tamper: 'other forbidden tools', rig: 'other programs', place: 'many' } as const;
type Kind = Exclude<Meaning, null>;
type Session = { id: string; userId: string; regionId: string; gameSlug: string; trialPassId: string | null; attempt: number; title: string; launcher: string };
type Line = { program: string; place: string; times: number; startedBy: string | null; signed?: boolean };

/**
 * Writes down what a player tried: one line per program and session in the log (tamper.program_refused or rig.program_refused), at the
 * moment it is heard of. Lines of the log can't be changed, so how often it was tried stands in "RefusedProgram" and is put to the line
 * when somebody reads it (countedUp). The PC says everything it has seen in every answer, so nothing is lost when one goes missing.
 */
export class AttemptsNote {
  private readonly log = new Logger('Attempts');
  /** what this process has already written down, by launch: a PC says the same every few seconds */
  private readonly told = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
  ) {}

  /** Never throws. Whatever goes wrong here, the session goes on. */
  async note(vm: string, f: LaunchFacts): Promise<void> {
    try {
      const a = readAttempts(f);
      if (!a) return;
      const said = JSON.stringify(a);
      if (this.told.get(f.id) === said) return;
      await retrying(() => this.prisma.$transaction((tx) => this.write(tx, vm, f.id, a)));
      if (this.told.size >= 1000) this.told.clear();
      this.told.set(f.id, said);
    } catch (e) {
      this.log.warn(`what was tried on ${vm} is not written down: ${(e as Error).message}`);
    }
  }

  private async write(tx: Tx, vm: string, launchId: string, a: Attempts) {
    // one after the other for a session: two API processes can hear of it at the same moment
    const [s] = await tx.$queryRaw<Session[]>`
      SELECT s."id", s."userId", s."regionId", s."gameSlug", s."trialPassId", l."attempt", i."title", i."launcher"::text AS "launcher"
      FROM "GameLaunch" l JOIN "PlaySession" s ON s."id" = l."sessionId" JOIN "GameInstall" i ON i."id" = l."installId"
      WHERE l."id" = ${launchId} AND l."rigName" = ${vm} FOR NO KEY UPDATE OF l`;
    if (!s) return;
    const known = await tx.$queryRaw<(Line & { tamper: boolean })[]>`SELECT "program", "place", "times", "startedBy", "tamper" FROM "RefusedProgram" WHERE "sessionId" = ${s.id}`;
    const events: NewActivity[] = [];
    for (const kind of ['tamper', 'rig'] as const) {
      const own = known.filter((k) => k.tamper === (kind === 'tamper') && k.place !== MORE.place);
      let room = LINES[kind] - own.length;
      let rest = kind === 'rig' ? a.more : 0;
      for (const r of a.refused.filter((x) => meaning(x) === kind)) {
        const had = own.some((k) => k.program === r.program && k.place === r.place);
        if (!had && room <= 0) rest += r.times;
        else {
          if (!had) room--;
          if (await this.line(tx, s, kind, r)) events.push(this.event(s, vm, kind, r));
        }
      }
      const more = { program: MORE[kind], place: MORE.place, times: rest, startedBy: null };
      if (rest && (await this.line(tx, s, kind, more))) events.push(this.event(s, vm, kind, more));
    }
    const about = { userId: s.userId, regionId: s.regionId, sessionId: s.id, trialPassId: s.trialPassId, rigName: vm, gameSlug: s.gameSlug };
    // each once per session, whatever the PC goes on saying
    if (a.stream) events.push({ type: 'tamper.machine_changed', ...about, reason: 'stream_program', sourceId: `machine:${s.id}:stream_program`, data: { ...a.stream, attempt: s.attempt } });
    if (a.clock) events.push({ type: 'tamper.clock_jump', ...about, sourceId: `clock:${s.id}:jump`, data: { ...a.clock, skewed: true, backwards: a.clock.seconds < 0, attempt: s.attempt } });
    await this.events.add(tx, events);
  }

  /** True when it is new in this session. The count only goes up: an answer that comes late changes nothing. */
  private async line(tx: Tx, s: Session, kind: Kind, r: Line) {
    const [row] = await tx.$queryRaw<{ fresh: boolean }[]>`
      INSERT INTO "RefusedProgram" AS p ("sessionId", "program", "place", "tamper", "times", "startedBy") VALUES (${s.id}, ${r.program}, ${r.place}, ${kind === 'tamper'}, ${r.times}, ${r.startedBy})
      ON CONFLICT ("sessionId", "program", "place") DO UPDATE SET "times" = EXCLUDED."times", "lastAt" = GREATEST(clock_timestamp(), p."firstAt"), "startedBy" = COALESCE(p."startedBy", EXCLUDED."startedBy") WHERE p."times" < EXCLUDED."times"
      RETURNING (xmax = 0) AS fresh`;
    return row?.fresh === true;
  }

  private event(s: Session, vm: string, kind: Kind, r: Line): NewActivity {
    return {
      type: `${kind}.program_refused`, userId: s.userId, regionId: s.regionId, sessionId: s.id, trialPassId: s.trialPassId, rigName: vm, gameSlug: s.gameSlug,
      sourceId: `refused:${s.id}:${r.place}:${r.program}`,
      data: { program: r.program, place: r.place, times: r.times, startedBy: r.startedBy, signed: r.signed ?? null, attempt: s.attempt, asked: s.title, launcher: s.launcher },
    };
  }
}

/** For the reports: how often it was tried by now, and the whole of it in words (`why`). Only for the lines that need it. */
export async function countedUp<T extends { type: string; sessionId: string | null; data: unknown }>(prisma: PrismaService, rows: T[]): Promise<T[]> {
  const mine = rows.filter((e) => e.type.endsWith('.program_refused') && e.sessionId);
  if (!mine.length) return rows;
  const counts = await prisma.$queryRaw<{ sessionId: string; program: string; place: string; times: number; lastAt: Date }[]>`
    SELECT "sessionId", "program", "place", "times", "lastAt" FROM "RefusedProgram" WHERE "sessionId" = ANY(${[...new Set(mine.map((e) => e.sessionId!))]}::text[])`;
  const of = new Map(counts.map((c) => [`${c.sessionId}|${c.place}|${c.program}`, c]));
  return rows.map((e) => {
    if (!mine.includes(e)) return e;
    const d = e.data as { program: string; place: string; times: number };
    const now = of.get(`${e.sessionId}|${d.place}|${d.program}`);
    const data = { ...d, ...(now && { times: now.times, lastAt: now.lastAt }) };
    return { ...e, data: { ...data, why: inWords(data) } };
  });
}
