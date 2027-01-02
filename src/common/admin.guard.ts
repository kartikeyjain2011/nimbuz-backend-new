import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth';
import { ConsoleDoor } from './console-door';

/** Our own team: Clerk user ids in ADMIN_USER_IDS, separated by commas. */
export const isAdmin = (userId: string, env: NodeJS.ProcessEnv = process.env) => !!userId && (env.ADMIN_USER_IDS ?? '').split(',').some((id) => id.trim() === userId);

/** Only the accounts in ADMIN_USER_IDS, and only through the door of the team's console. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly door: ConsoleDoor,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    const { auth, headers } = ctx.switchToHttp().getRequest<Request & { auth?: AuthUser }>();
    if (!auth || !isAdmin(auth.userId, { ADMIN_USER_IDS: this.config.get<string>('ADMIN_USER_IDS') })) throw new ForbiddenException();
    if (!(await this.door.letsIn(headers['x-console-pass']))) throw new ForbiddenException();
    return true;
  }
}

export const FOR_THE_TEAM = 'forTheTeam';
/**
 * What only the team may ask or do. Three things are needed, all of them: a sign-in made in the console itself (one from the
 * website isn't taken, see ClerkAuthGuard), an account in ADMIN_USER_IDS, and the pass of the console's door.
 */
export const ForTheTeam = () => applyDecorators(SetMetadata(FOR_THE_TEAM, true), UseGuards(AdminGuard));
