import type { RigsService } from '../infra/rigs.service';
import type { Tx } from '../prisma/sql';
import type { ActivityLog } from '../activity/activity-log.service';
import type { EndReason } from './play.rules';

/** For the account-deletion webhook: nothing of a deleted player may keep a machine. Part of the deleting transaction. */
export async function endEverything(tx: Tx, userId: string, rigs: RigsService, events: ActivityLog) {
  const why = 'account_deleted' satisfies EndReason;
  const sessions = await tx.$queryRaw<{ id: string; regionId: string }[]>`
    UPDATE "PlaySession" SET "status" = 'ended', "endReason" = ${why}, "endedAt" = GREATEST(clock_timestamp(), "startedAt", "runningAt"), "playedUntil" = "runningAt", "updatedAt" = clock_timestamp()
    WHERE "userId" = ${userId} AND "status" IN ('starting', 'running') RETURNING "id", "regionId"`;
  const entries = await tx.$queryRaw<{ id: string; regionId: string }[]>`
    UPDATE "QueueEntry" SET "status" = 'cancelled', "endReason" = ${why}, "endedAt" = GREATEST(clock_timestamp(), "createdAt"), "updatedAt" = clock_timestamp()
    WHERE "userId" = ${userId} AND "status" IN ('waiting', 'ready') RETURNING "id", "regionId"`;
  for (const s of sessions) await rigs.release(tx, s.id);
  if (entries.length) await tx.$executeRaw`UPDATE "Rig" SET "status" = 'free', "queueEntryId" = NULL, "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp() WHERE "queueEntryId" = ANY(${entries.map((e) => e.id)}::text[])`;
  await events.add(tx, [
    ...sessions.map((s) => ({ type: 'session.ended' as const, userId, regionId: s.regionId, sessionId: s.id, reason: why })),
    ...entries.map((e) => ({ type: 'queue.left' as const, userId, regionId: e.regionId, queueEntryId: e.id, reason: why })),
  ]);
}
