import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth';

/** Our own team: Clerk user ids in ADMIN_USER_IDS, separated by commas. */
export const isAdmin = (userId: string, env: NodeJS.ProcessEnv = process.env) => !!userId && (env.ADMIN_USER_IDS ?? '').split(',').some((id) => id.trim() === userId);

/** Only the accounts in ADMIN_USER_IDS. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(ctx: ExecutionContext) {
    const { auth } = ctx.switchToHttp().getRequest<Request & { auth?: AuthUser }>();
    const admins = (this.config.get<string>('ADMIN_USER_IDS') ?? '').split(',').map((s) => s.trim());
    if (!auth || !admins.includes(auth.userId)) throw new ForbiddenException();
    return true;
  }
}
