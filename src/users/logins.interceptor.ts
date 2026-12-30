import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { ActivityLog } from '../activity/activity-log.service';
import { ClerkService, type AuthUser } from '../auth/auth';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from './users.service';

const REMEMBER = 20_000;

/**
 * Writes a login down when its first request arrives. Clerk's notice (session.created) does the same with the same key,
 * so each login is in the log once, whichever comes first, and also where Clerk's notices can't reach, like localhost.
 * The request doesn't wait for this and can't fail because of it.
 */
@Injectable()
export class LoginsInterceptor implements NestInterceptor {
  private readonly log = new Logger('Logins');
  private readonly known = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly clerk: ClerkService,
    private readonly users: UsersService,
    private readonly events: ActivityLog,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler) {
    const auth = ctx.switchToHttp().getRequest<Request & { auth?: AuthUser }>().auth;
    if (auth?.sessionId && !this.known.has(auth.sessionId)) void this.note(auth.userId, auth.sessionId);
    return next.handle();
  }

  async note(userId: string, sessionId: string) {
    if (this.known.size >= REMEMBER) this.known.clear(); // the database still knows them
    this.known.add(sessionId);
    const sourceId = `login:${sessionId}`;
    try {
      if (await this.prisma.playEvent.findUnique({ where: { sourceId }, select: { seq: true } })) return;
      const [signedInAt] = await Promise.all([
        this.clerk.client.sessions.getSession(sessionId).then((s) => (s.createdAt ? new Date(s.createdAt).toISOString() : null), () => null),
        this.users.ensure(userId),
      ]);
      await this.events.record([{ type: 'auth.login', userId, sourceId, data: { signedInAt } }]);
    } catch (e) {
      this.known.delete(sessionId); // the next request tries again
      this.log.warn(`login not written down yet: ${(e as Error).message.split('\n').at(-1)}`);
    }
  }
}
