import { createClerkClient, verifyToken, type User } from '@clerk/backend';
import { decodeJwt, verifyJwt } from '@clerk/backend/jwt';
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
import { FOR_THE_TEAM } from '../common/admin.guard';
import { ConsoleDoor } from '../common/console-door';
import { within } from '../outside/within';

export type AuthUser = { userId: string; sessionId?: string };

const IS_PUBLIC = 'isPublic';
/** What Clerk writes on a session token's head; older ones say nothing. Tokens of machines and other apps have other marks. */
const SESSION_TOKEN = 'cl_B7d4PD111AAA';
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
   * What only the team may ask takes sign-ins made in the team's console and no others: one that leaks on the website is worth
   * nothing there, and one from the console is worth nothing on the website. On a developer's machine both may be the same.
   */
  private get console() {
    const own = (this.config.get<string>('CONSOLE_ORIGIN') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return own.length || this.config.get('NODE_ENV') === 'production' ? own : this.origins;
  }

  private keys?: Map<string, JsonWebKey>;
  /** Clerk's public keys by their id: what https://<frontend api>/.well-known/jwks.json says, in CLERK_JWKS. */
  private known(kid: string) {
    this.keys ??= new Map((JSON.parse(this.config.get<string>('CLERK_JWKS')?.trim() || '{"keys":[]}') as { keys: (JsonWebKey & { kid: string })[] }).keys.map((k) => [k.kid, k]));
    return this.keys.get(kid);
  }

  /**
   * With a key we have, no question to Clerk is needed: whoever is signed in stays signed in while Clerk's API doesn't
   * answer. Clerk has two keys, its own and the one of the service that takes over in an outage. Should it get new ones, or
   * for any other kind of token, Clerk's library does it all, which asks for the keys every five minutes.
   */
  private async read(token: string, authorizedParties: string[]) {
    const { kid, cat } = decodeJwt(token).header as { kid: string; cat?: string };
    const key = cat === undefined || cat === SESSION_TOKEN ? this.known(kid) : undefined;
    return key ? verifyJwt(token, { key, authorizedParties }) : verifyToken(token, { secretKey: this.config.getOrThrow('CLERK_SECRET_KEY'), authorizedParties });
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
      const team = this.reflector.getAllAndOverride<boolean>(FOR_THE_TEAM, [ctx.getHandler(), ctx.getClass()]);
      const from = team ? this.console : this.origins;
      const claims = await this.read(token, from);
      // Clerk's library lets a token pass that doesn't say where it was made, and every one when the list is empty
      if (team && !from.includes(claims.azp ?? '')) throw new Error('not made in the console');
      req.auth = { userId: claims.sub, sessionId: claims.sid };
      return true;
    } catch {
      if (isPublic) return true;
      throw new UnauthorizedException('Invalid or expired session');
    }
  }
}

@Global()
@Module({ providers: [ClerkService, ConsoleDoor], exports: [ClerkService, ConsoleDoor] })
export class AuthModule {}
