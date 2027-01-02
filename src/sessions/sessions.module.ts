import { Body, CanActivate, Controller, Delete, ExecutionContext, Get, HttpCode, Injectable, Module, Param, Post, Req, Sse, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { Allow, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import type { Request } from 'express';
import { ClientAddresses, clientOf } from '../activity/client-addresses';
import { CurrentUser, Public, type AuthUser } from '../auth/auth';
import { LaunchService } from '../infra/launch.service';
import { StatsModule } from '../stats/stats.module';
import { LinkService } from './link.service';
import { PlayWorker } from './play-worker.service';
import { QueueService, type QueueView } from './queue.service';
import { SessionsService } from './sessions.service';
import { UsageService } from './usage.service';

class JoinQueueDto {
  @IsString() @MaxLength(200) game!: string;
  @IsString() @MaxLength(60) region!: string;
  /** true = join the separate trial queue with a ₹99 trial pass */
  @IsOptional() @IsBoolean() trial?: boolean;
  /** which store's copy: that store has to say that the player owns it */
  @IsOptional() @IsString() @MaxLength(40) launcher?: string;
}

class DeviceDto {
  @IsString() @MaxLength(100) name!: string;
  @IsIn(['desktop', 'phone', 'tablet', 'tv']) kind!: string;
  @IsOptional() @IsString() @MaxLength(400) userAgent?: string;
}

class StartSessionDto {
  @IsString() queueId!: string;
  /** steam | epic | ubisoft | ea, or its name. One the game isn't installed with is ignored. */
  @IsOptional() @IsString() @MaxLength(40) launcher?: string;
  @IsOptional() @IsString() @MaxLength(20) resolution?: string;
  @IsOptional() @IsInt() @Min(1) @Max(480) fps?: number;
  @IsOptional() @ValidateNested() @Type(() => DeviceDto) device?: DeviceDto;
}

class EndSessionDto {
  /** The rig closed the session because no game was running (it waits 5 minutes). */
  @IsOptional() @IsIn(['game_not_started']) reason?: 'game_not_started';
}

class HeartbeatDto {
  /** there is a picture on the player's screen right now */
  @IsBoolean() playing!: boolean;
  /**
   * What the browser measured since its last check-in: seconds, fps, targetFps, width, height, bitrateKbps, lossPercent,
   * pingMs, jitterMs, freezes, codec. Not checked here: a wrong number is left out, it must never cost anyone their game.
   */
  @Allow() stream?: unknown;
}

/** What this stream got through the player's line in the last second or two. */
class LinkDto {
  @IsNumber() @Min(0) @Max(1_000_000) goodputKbps!: number;
  @IsNumber() @Min(0) @Max(100) lossPercent!: number;
  @IsInt() @Min(1) @Max(500) targetFps!: number;
  @IsInt() @Min(1) @Max(16_384) height!: number;
}

type OwnPlace = Request & { auth: AuthUser; place: QueueView };

/** Before the event stream starts, so a wrong id is a plain 404 and not an event the browser reconnects after forever. */
@Injectable()
class OwnPlaceGuard implements CanActivate {
  constructor(private readonly queue: QueueService) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<OwnPlace>();
    req.place = await this.queue.status(req.auth.userId, String(req.params.id));
    return true;
  }
}

@ApiTags('sessions')
@ApiBearerAuth()
@Controller()
export class SessionsController {
  constructor(
    private readonly queue: QueueService,
    private readonly sessions: SessionsService,
    private readonly usageService: UsageService,
    private readonly launches: LaunchService,
    private readonly links: LinkService,
    private readonly addresses: ClientAddresses,
  ) {}

  @Public()
  @Get('regions')
  regions() {
    return this.queue.regions();
  }

  /** Join the line, or get the place you already have there. 409 ALREADY_PLAYING includes the session to go back to. */
  @Post('queue')
  join(@CurrentUser() { userId }: AuthUser, @Body() dto: JoinQueueDto) {
    return this.queue.join(userId, dto.game, dto.region, { trial: dto.trial, launcher: dto.launcher });
  }

  @Get('queue/:id')
  status(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.queue.status(userId, id);
  }

  /** The same, pushed as it changes (text/event-stream). While it's open the player counts as waiting. */
  @UseGuards(OwnPlaceGuard)
  @Sse('queue/:id/stream')
  watch(@CurrentUser() { userId }: AuthUser, @Req() req: OwnPlace) {
    return this.queue.watch(userId, req.place.id, req.place);
  }

  @Delete('queue/:id')
  @HttpCode(204)
  async leave(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    await this.queue.leave(userId, id);
  }

  /** Your turn: start the session. Calling it again returns the same one. */
  @Post('sessions')
  async start(@CurrentUser() { userId }: AuthUser, @Body() dto: StartSessionDto, @Req() req: Request) {
    const session = await this.sessions.start(userId, dto.queueId, dto);
    void this.addresses.session('session', userId, session.id, clientOf(req, req.ip));
    return session;
  }

  /** The player's page calls this every 10 s. Without it the session ends after a few minutes. */
  @Post('sessions/:id/heartbeat')
  @HttpCode(200)
  heartbeat(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto: HeartbeatDto) {
    return this.sessions.seen(userId, id, dto.playing, dto.stream);
  }

  /** Every 2 s while playing: how much of the player's line this stream may use. `share` is null when it has the line to itself. */
  @Post('sessions/:id/link')
  @HttpCode(200)
  link(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto: LinkDto, @Req() req: Request) {
    return this.links.report(userId, id, req.ip, dto);
  }

  /** "Try again" after the game didn't start or was closed: the machine opens the same game once more. */
  @Post('sessions/:id/launch')
  @HttpCode(200)
  relaunch(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.launches.retry(userId, id);
  }

  /**
   * "Load the sign-in again": the store's window at its sign-in is closed and opened anew, in the same session and within the same five
   * minutes. 409 NOT_NOW when no sign-in is open, 409 TOO_SOON within 15 seconds of the last time.
   */
  @Post('sessions/:id/reload-store')
  @HttpCode(200)
  reloadStore(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.launches.reloadStore(userId, id);
  }

  @Post('sessions/:id/end')
  end(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto?: EndSessionDto) {
    return this.sessions.end(userId, id, dto?.reason);
  }

  @Get('sessions')
  history(@CurrentUser() { userId }: AuthUser) {
    return this.sessions.history(userId);
  }

  @Get('sessions/recent')
  recent(@CurrentUser() { userId }: AuthUser) {
    return this.sessions.recent(userId);
  }

  /** Gaming hours: this month's limit / used / remaining, reset date, and the live session (if any). */
  @Get('usage')
  usage(@CurrentUser() { userId }: AuthUser) {
    return this.usageService.usage(userId);
  }

  /** Stored gaming time per month (newest first): plan, hours included, used, remaining, sessions. */
  @Get('usage/history')
  usageHistory(@CurrentUser() { userId }: AuthUser) {
    return this.usageService.history(userId);
  }

  /** Same as GET /usage, pushed live as server-sent events (text/event-stream). */
  @Sse('usage/stream')
  usageStream(@CurrentUser() { userId }: AuthUser) {
    return this.usageService.stream(userId);
  }

  /** Poll while status is "starting"; when "running" includes { stream: { url, token } } for the VM's agent. */
  @Get('sessions/:id')
  get(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.sessions.get(userId, id);
  }
}

@Module({ imports: [StatsModule], controllers: [SessionsController], providers: [QueueService, SessionsService, LinkService, UsageService, PlayWorker, OwnPlaceGuard], exports: [QueueService, SessionsService] })
export class SessionsModule {}
