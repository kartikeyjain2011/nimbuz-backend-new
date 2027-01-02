import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ActivityLog, type NewActivity } from '../activity/activity-log.service';
import { isAdmin } from '../common/admin.guard';
import { RigsService } from '../infra/rigs.service';
import { PrismaService } from '../prisma/prisma.service';
import type { Tx } from '../prisma/sql';
import { QueueService } from '../sessions/queue.service';
import { SessionsService } from '../sessions/sessions.service';

/**
 * What the team can do from its console. Everything is written into the log first: who, what, why. So there is nothing that was
 * done and nobody knows by whom, not even when it goes wrong halfway. The log can't be changed afterwards.
 */
@Injectable()
export class ControlService {
  private readonly log = new Logger('Console');

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
    private readonly sessions: SessionsService,
    private readonly queue: QueueService,
    private readonly rigs: RigsService,
  ) {}

  private async note(tx: Tx, by: string, did: string, why: string | null, about: Partial<Omit<NewActivity, 'type' | 'reason' | 'data'>> = {}, more: Record<string, string | number | boolean | null> = {}) {
    await this.events.add(tx, [{ type: 'admin.acted', userId: null, ...about, reason: did, data: { by, why, ...more } }]);
    this.log.log(`${did} by ${by}${about.userId ? ` for ${about.userId}` : ''}${about.rigName ? ` on ${about.rigName}` : ''}`);
  }

  /** The player sees that our team has ended it. Their hours count up to now. */
  async endSession(by: string, id: string, why: string) {
    const s = await this.prisma.playSession.findUnique({ where: { id }, select: { userId: true, vmName: true, gameSlug: true, regionId: true } });
    if (!s) throw new NotFoundException('There is no such session');
    await this.note(this.prisma, by, 'session.end', why, { userId: s.userId, sessionId: id, rigName: s.vmName, gameSlug: s.gameSlug, regionId: s.regionId });
    return { ended: await this.sessions.endByTeam(id) };
  }

  /** Nobody new gets it. Whoever plays on it plays on. */
  async pcOut(by: string, name: string, why: string) {
    return this.prisma.$transaction(async (tx) => {
      const rig = await this.rigs.outOfService(tx, name, { why, by });
      if (!rig) throw new NotFoundException('There is no such PC');
      await this.note(tx, by, 'pc.out', why, { rigName: name, regionId: rig.regionId });
      return { name, status: rig.status };
    });
  }

  async pcBack(by: string, name: string) {
    return this.prisma.$transaction(async (tx) => {
      const rig = await this.rigs.outOfService(tx, name, null);
      if (!rig) throw new NotFoundException('There is no such PC');
      await this.note(tx, by, 'pc.back', null, { rigName: name, regionId: rig.regionId });
      return { name, status: rig.status };
    });
  }

  /** From this moment on: no queue, no session, no purchase. What runs is ended. Their data and their plan stay as they are. */
  async block(by: string, id: string, why: string) {
    if (isAdmin(id)) throw new BadRequestException('This is an account of our own team');
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.$executeRaw`UPDATE "User" SET "blockedAt" = COALESCE("blockedAt", clock_timestamp()), "blockedWhy" = ${why}, "blockedBy" = ${by}, "updatedAt" = clock_timestamp() WHERE "id" = ${id}`;
      if (!n) throw new NotFoundException('There is no such player');
      await this.note(tx, by, 'player.block', why, { userId: id });
    });
    const [live, waiting] = await Promise.all([
      this.prisma.playSession.findMany({ where: { userId: id, status: { in: ['starting', 'running'] } }, select: { id: true } }),
      this.prisma.queueEntry.findMany({ where: { userId: id, status: { in: ['waiting', 'ready'] } }, select: { id: true } }),
    ]);
    for (const e of waiting) await this.queue.leave(id, e.id, 'no_access');
    for (const s of live) await this.sessions.endByTeam(s.id);
    return { blocked: true, ended: live.length };
  }

  async unblock(by: string, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.$executeRaw`UPDATE "User" SET "blockedAt" = NULL, "blockedWhy" = NULL, "blockedBy" = NULL, "updatedAt" = clock_timestamp() WHERE "id" = ${id}`;
      if (!n) throw new NotFoundException('There is no such player');
      await this.note(tx, by, 'player.unblock', null, { userId: id });
    });
    return { blocked: false };
  }

  /** For what another service does (waitlist, library): only the line in the log. */
  did(by: string, what: string, why: string | null, about: Partial<Omit<NewActivity, 'type' | 'reason' | 'data'>> = {}, more: Record<string, string | number | boolean | null> = {}) {
    return this.note(this.prisma, by, what, why, about, more);
  }
}
