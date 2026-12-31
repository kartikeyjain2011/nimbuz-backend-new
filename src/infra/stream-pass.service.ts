import { Injectable } from '@nestjs/common';
import { ActivityLog, type NewActivity } from '../activity/activity-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { StreamTokenService, type StreamClaims } from './stream-token.service';

/**
 * Is this pass good right now? Only for the player and machine of a session that is running. Every other pass is counted
 * and written down as tampering, with the reason and never the pass.
 */
@Injectable()
export class StreamPassService {
  constructor(
    private readonly tokens: StreamTokenService,
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
  ) {}

  async check(token: string, from: string | undefined): Promise<StreamClaims | null> {
    const { claims, reason } = this.tokens.inspect(token);
    const refuse = async (event: NewActivity) => {
      await this.events.suspicious(event, from);
      return null;
    };
    if (reason !== 'ok' || !claims) return refuse({ type: 'tamper.bad_stream_pass', reason, userId: claims?.uid ?? null, sessionId: claims?.sid ?? null, rigName: claims?.vm ?? null });
    const s = await this.prisma.playSession.findUnique({ where: { id: claims.sid }, select: { id: true, userId: true, status: true, vmName: true, gameSlug: true, regionId: true } });
    const about = { userId: claims.uid, sessionId: claims.sid, gameSlug: s?.gameSlug, regionId: s?.regionId, rigName: s?.vmName ?? claims.vm };
    if (!s) return refuse({ type: 'tamper.bad_stream_pass', reason: 'no_such_session', ...about });
    if (s.userId !== claims.uid) return refuse({ type: 'tamper.second_account', reason: 'other_players_session', ...about, userId: s.userId, data: { otherUser: claims.uid } });
    if (s.status !== 'running') return refuse({ type: 'tamper.reused_stream_pass', reason: `session_${s.status}`, ...about });
    if (claims.vm !== (s.vmName ?? 'local')) return refuse({ type: 'tamper.bad_stream_pass', reason: 'other_machine', ...about, data: { machine: claims.vm } });
    return claims;
  }
}
