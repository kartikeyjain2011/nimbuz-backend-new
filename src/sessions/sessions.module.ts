import { Body, Controller, Delete, Get, HttpCode, Module, Param, Post, Sse } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, ValidateNested } from 'class-validator';
import { CurrentUser, Public, type AuthUser } from '../auth/auth';
import { StatsModule } from '../stats/stats.module';
import { SessionsService } from './sessions.service';
import { UsageService } from './usage.service';

class JoinQueueDto {
  @IsString() game!: string;
  @IsString() region!: string;
  /** true = join the separate trial queue with a ₹99 trial pass */
  @IsOptional() @IsBoolean() trial?: boolean;
}

class DeviceDto {
  @IsString() name!: string;
  @IsIn(['desktop', 'phone', 'tablet', 'tv']) kind!: string;
  @IsOptional() @IsString() userAgent?: string;
}

class StartSessionDto {
  @IsString() queueId!: string;
  @IsOptional() @IsIn(['Steam', 'GOG', 'Epic']) launcher?: string;
  @IsOptional() @IsString() resolution?: string;
  @IsOptional() @IsInt() fps?: number;
  @IsOptional() @ValidateNested() @Type(() => DeviceDto) device?: DeviceDto;
}

@ApiTags('sessions')
@ApiBearerAuth()
@Controller()
export class SessionsController {
  constructor(
    private readonly sessions: SessionsService,
    private readonly usageService: UsageService,
  ) {}

  @Public()
  @Get('regions')
  regions() {
    return this.sessions.regions();
  }

  @Post('queue')
  join(@CurrentUser() { userId }: AuthUser, @Body() dto: JoinQueueDto) {
    return this.sessions.join(userId, dto.game, dto.region, { trial: dto.trial });
  }

  @Get('queue/:id')
  status(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.sessions.status(userId, id);
  }

  @Delete('queue/:id')
  @HttpCode(204)
  async leave(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    await this.sessions.leave(userId, id);
  }

  @Post('sessions')
  start(@CurrentUser() { userId }: AuthUser, @Body() dto: StartSessionDto) {
    return this.sessions.start(userId, dto.queueId, dto);
  }

  @Post('sessions/:id/end')
  end(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.sessions.end(userId, id);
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

@Module({ imports: [StatsModule], controllers: [SessionsController], providers: [SessionsService, UsageService] })
export class SessionsModule {}
