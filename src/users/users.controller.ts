import { BadRequestException, Body, Controller, Get, Headers, Patch, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, Length, Matches } from 'class-validator';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Webhook } from 'svix';
import { ActivityLog } from '../activity/activity-log.service';
import { CurrentUser, Public, type AuthUser } from '../auth/auth';
import { UsersService } from './users.service';

class UpdateMeDto {
  @IsOptional() @IsString() @Length(2, 40) name?: string;
  @IsOptional() @Matches(/^\w{3,20}$/) username?: string;
  @IsOptional() @Matches(/^\+?[\d\s-]{10,16}$/) phone?: string;
  @IsOptional() @IsDateString() dateOfBirth?: string;
}

@ApiTags('users')
@ApiBearerAuth()
@Controller()
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly config: ConfigService,
    private readonly events: ActivityLog,
  ) {}

  @Get('me')
  me(@CurrentUser() { userId }: AuthUser) {
    return this.users.me(userId);
  }

  @Patch('me')
  update(@CurrentUser() { userId }: AuthUser, @Body() dto: UpdateMeDto) {
    return this.users.update(userId, dto);
  }

  /** Clerk → Dashboard → Webhooks → endpoint `/webhooks/clerk`, events user.created / updated / deleted and session.created (logins). */
  @Public()
  @Post('webhooks/clerk')
  async clerkWebhook(@Req() req: RawBodyRequest<Request>, @Headers() headers: Record<string, string>) {
    const secret = this.config.get<string>('CLERK_WEBHOOK_SECRET');
    if (!secret || !req.rawBody) throw new BadRequestException('Webhook not configured');

    const body = req.rawBody.toString('utf8');
    try {
      // only checks: since svix 2 it doesn't hand the message back
      new Webhook(secret).verify(body, { 'svix-id': headers['svix-id'], 'svix-timestamp': headers['svix-timestamp'], 'svix-signature': headers['svix-signature'] });
    } catch {
      await this.events.suspicious({ type: 'tamper.bad_signature', userId: null, reason: 'clerk_webhook' }, req.ip);
      throw new BadRequestException('Invalid signature');
    }
    const evt = JSON.parse(body) as { type: string; data: { id: string } & Record<string, unknown> };

    if (evt.type === 'user.created' || evt.type === 'user.updated') await this.users.upsertFromClerk(evt.data);
    if (evt.type === 'session.created') {
      const { user_id: userId, created_at: at } = evt.data as { user_id?: string; created_at?: number };
      if (userId) {
        await this.users.ensure(userId); // at sign-up this notice can be the first one
        await this.events.record([{ type: 'auth.login', userId, sourceId: `login:${evt.data.id}`, data: { signedInAt: at ? new Date(at).toISOString() : null } }]);
      }
    }
    if (evt.type === 'user.deleted') await this.users.remove(evt.data.id);
    return { received: true };
  }
}
