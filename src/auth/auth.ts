import { createClerkClient, verifyToken, type User } from '@clerk/backend';
import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Global,
  Injectable,
  Module,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { within } from '../outside/within';

export type AuthUser = { userId: string; sessionId?: string };

const IS_PUBLIC = 'isPublic';
/** Skip Clerk auth (health checks, webhooks, public catalog). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** The signed-in Clerk user on this request. */
export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest<Request & { auth: AuthUser }>().auth);

@Injectable()
export class ClerkService {
  readonly client;
  constructor(readonly config: ConfigService) {
    this.client = createClerkClient({ secretKey: config.getOrThrow('CLERK_SECRET_KEY'), publishableKey: config.get('CLERK_PUBLISHABLE_KEY') });
  }

  /** The account as it is at Clerk right now. Null = there is none (any more). Throws when Clerk doesn't say. */
  async find(userId: string): Promise<User | null> {
    return within(10_000, this.client.users.getUser(userId), 'no answer from Clerk').catch((e: Error & { status?: number }) => {
      if (e.status === 404) return null;
      throw e;
    });
  }

  /** Everyone with an account. */
  async everyone(): Promise<User[]> {
    const all: User[] = [];
    for (let offset = 0; ; offset += 500) {
      const { data } = await within(30_000, this.client.users.getUserList({ limit: 500, offset, orderBy: '+created_at' }), 'no answer from Clerk');
      all.push(...data);
      if (data.length < 500) return all;
    }
  }
}

/**
 * Global guard: every route needs a valid Clerk session token (`Authorization: Bearer <token>`)
 * unless marked @Public(). The website gets the token from Clerk's `getToken()`.
 */
@Injectable()
export class ClerkAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
  ) {}

  /** Only accept session tokens minted for our own site (Clerk's `azp` claim), not another app on the same instance. */
  private get origins() {
    return (this.config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean);
  }

  /**
   * With CLERK_JWT_KEY (the instance's public keys, one after the other) no question to Clerk is needed, so whoever is signed
   * in stays signed in while Clerk's API doesn't answer. Clerk has two: its own and the one of the service that takes over
   * in an outage. Should it change them, the old way still works: it is asked for the new ones.
   */
  private async read(token: string) {
    const keys = this.config.get<string>('CLERK_JWT_KEY')?.match(/-----BEGIN PUBLIC KEY-----[^-]+-----END PUBLIC KEY-----/g) ?? [], authorizedParties = this.origins;
    for (const jwtKey of keys) {
      try {
        return await verifyToken(token, { jwtKey, authorizedParties });
      } catch (e) {
        if ((e as { reason?: string }).reason !== 'token-invalid-signature') throw e;
      }
    }
    return verifyToken(token, { secretKey: this.config.getOrThrow('CLERK_SECRET_KEY'), authorizedParties });
  }

  async canActivate(ctx: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    const req = ctx.switchToHttp().getRequest<Request & { auth?: AuthUser }>();
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;

    if (!token) {
      if (isPublic) return true;
      throw new UnauthorizedException('Missing bearer token');
    }

    try {
      const claims = await this.read(token);
      req.auth = { userId: claims.sub, sessionId: claims.sid };
      return true;
    } catch {
      if (isPublic) return true;
      throw new UnauthorizedException('Invalid or expired session');
    }
  }
}

@Global()
@Module({ providers: [ClerkService], exports: [ClerkService] })
export class AuthModule {}
