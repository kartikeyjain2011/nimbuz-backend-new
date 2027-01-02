import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Patch, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsDateString, IsOptional, IsString, Length, Matches } from 'class-validator';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Webhook } from 'svix';
import { ActivityLog } from '../activity/activity-log.service';
import { CurrentUser, Public, type AuthUser } from '../auth/auth';
import { Inbox } from '../outside/inbox.service';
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
    private readonly inbox: Inbox,
  ) {}

  @Get('me')
  me(@CurrentUser() { userId }: AuthUser) {
    return this.users.me(userId);
  }

  @Patch('me')
  update(@CurrentUser() { userId }: AuthUser, @Body() dto: UpdateMeDto) {
    return this.users.update(userId, dto);
  }

  /**
   * Clerk → Webhooks → endpoint `/v1/webhooks/clerk`, events user.created, user.updated and user.deleted. Only written down
   * here; what it is about is asked at Clerk again when it's worked off (ClerkMessages), so of its content we keep the ids.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 3000 } }) // many people's messages come from one address
  @Post('webhooks/clerk')
  @HttpCode(200)
  async clerkWebhook(@Req() req: RawBodyRequest<Request>, @Headers() headers: Record<string, string>) {
    const secret = this.config.get<string>('CLERK_WEBHOOK_SECRET');
    if (!secret || !req.rawBody) throw new BadRequestException('Webhook not configured');

    const body = req.rawBody.toString('utf8');
    try {
      // only checks: since svix 2 it doesn't hand the message back. Also refuses one that is older than five minutes
      new Webhook(secret).verify(body, { 'svix-id': headers['svix-id'], 'svix-timestamp': headers['svix-timestamp'], 'svix-signature': headers['svix-signature'] });
    } catch {
      await this.events.suspicious({ type: 'tamper.bad_signature', userId: null, reason: 'clerk_webhook' }, req.ip);
      throw new BadRequestException('Invalid signature');
    }
    const { type, data } = JSON.parse(body) as { type: string; data: { id: string; user_id?: string; created_at?: number } };
    const isNew = await this.inbox.receive('clerk', `clerk:${headers['svix-id']}`, type, { id: data?.id, ...(data?.user_id && { userId: data.user_id, at: data.created_at }) });
    return { received: true, ...(!isNew && { duplicate: true }) };
  }
}
