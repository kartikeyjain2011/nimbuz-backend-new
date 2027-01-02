import { Body, Controller, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBooleanString, IsDateString, IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ActivityLog } from '../activity/activity-log.service';
import { type AuthUser, CurrentUser } from '../auth/auth';
import { ForTheTeam } from '../common/admin.guard';
import { GamesModule } from '../games/games.module';
import { GamesService } from '../games/games.service';
import { InventoryService } from '../infra/inventory.service';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsModule } from '../sessions/sessions.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { WaitlistService } from '../waitlist/waitlist.service';
import { ControlService } from './control.service';
import { liveNow } from './live';
import { type PlayersBy, ReportsService } from './reports.service';
import { SystemService } from './system.service';

class RangeDto {
  /** what somebody typed: a name, an address, a game, a PC */
  @IsOptional() @IsString() @MaxLength(200) q?: string;
  /** a player's id or e-mail address */
  @IsOptional() @IsString() @MaxLength(200) user?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) take?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(1_000_000) skip?: number;
}

class SessionsDto extends RangeDto {
  @IsOptional() @IsString() @MaxLength(100) pc?: string;
  @IsOptional() @IsString() @MaxLength(200) game?: string;
}

class PlayersDto extends RangeDto {
  @IsOptional() @IsIn(['new', 'played', 'hours']) by?: PlayersBy;
  @IsOptional() @IsIn(['yes', 'no']) plan?: 'yes' | 'no';
}

class EventsDto extends RangeDto {
  @IsOptional() @IsString() @MaxLength(100) session?: string;
  @IsOptional() @IsString() @MaxLength(100) pc?: string;
  /** a type (session.ended) or the start of one (tamper.) */
  @IsOptional() @IsString() @MaxLength(60) type?: string;
  /** only what somebody has to look at */
  @IsOptional() @IsBooleanString() signals?: string;
  /** false = without what we ourselves have looked at */
  @IsOptional() @IsBooleanString() looks?: string;
  /** older than this number */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) before?: number;
}

/** Nothing is done to a player or a PC without a reason that others can read later. */
class WhyDto {
  @IsString() @MinLength(3) @MaxLength(300) why!: string;
}

class ApproveDto {
  /** the people themselves. "The next 1000" would be one wrong click away from a thousand mails */
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @IsString({ each: true }) ids!: string[];
}

class InviteDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @IsEmail({}, { each: true }) emails!: string[];
}

class GameDto {
  /** null = a new game of its own */
  @IsOptional() @IsString() @MaxLength(200) game?: string | null;
}

/** Everything that was measured and written down, for the team's console. Only reads. */
@ApiTags('console')
@ApiBearerAuth()
@ForTheTeam()
@Controller('infra/report')
export class ReportController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
    private readonly reports: ReportsService,
    private readonly system: SystemService,
  ) {}

  /** Who of us looked at players' data, at most one line an hour for each report and each player. */
  private seen(userId: string, reason: string, about?: string) {
    return this.events.recordAtMost(60, { type: 'admin.viewed', userId, reason: about ? `${reason}: ${about}` : reason, data: { report: reason, about: about ?? null }, sessionId: null, rigName: userId });
  }

  /** Everything that happens right now: who plays what on which PC, from where, how well it runs; PCs, signals, peak hours. */
  @Get('live')
  async live(@CurrentUser() { userId }: AuthUser) {
    await this.seen(userId, 'live');
    return liveNow(this.prisma);
  }

  @Get('sessions')
  async sessions(@CurrentUser() { userId }: AuthUser, @Query() q: SessionsDto) {
    await this.seen(userId, 'sessions');
    return this.reports.sessions(q);
  }

  @Get('sessions/:id')
  async session(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    const all = await this.reports.session(id);
    await this.seen(userId, 'session', id);
    return all;
  }

  @Get('players')
  async players(@CurrentUser() { userId }: AuthUser, @Query() q: PlayersDto) {
    await this.seen(userId, 'players');
    return this.reports.players(q);
  }

  @Get('players/:id')
  async player(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    const all = await this.reports.player(id);
    await this.seen(userId, 'player', id);
    return all;
  }

  /** The activity log, newest first. */
  @Get('events')
  async activity(@CurrentUser() { userId }: AuthUser, @Query() q: EventsDto) {
    await this.seen(userId, 'events');
    return this.reports.events({ ...q, signals: q.signals === 'true', looks: q.looks !== 'false' });
  }

  @Get('pcs')
  async pcs(@CurrentUser() { userId }: AuthUser) {
    await this.seen(userId, 'pcs');
    return this.reports.pcs();
  }

  @Get('games')
  games() {
    return this.reports.games();
  }

  @Get('money')
  async money(@CurrentUser() { userId }: AuthUser) {
    await this.seen(userId, 'money');
    return this.reports.money();
  }

  @Get('waitlist')
  async waitlist(@CurrentUser() { userId }: AuthUser) {
    await this.seen(userId, 'waitlist');
    return this.reports.waitlist();
  }

  @Get('mails')
  async mails(@CurrentUser() { userId }: AuthUser, @Query() q: RangeDto) {
    await this.seen(userId, 'mails');
    return this.reports.mails(q);
  }

  /** Is everything working, here and at the services we use? */
  @Get('system')
  parts() {
    return this.system.now();
  }
}

/** What the team can do. Each of these is in the log with who did it and why. */
@ApiTags('console')
@ApiBearerAuth()
@ForTheTeam()
@Controller('infra/control')
export class ControlController {
  constructor(
    private readonly control: ControlService,
    private readonly waitlist: WaitlistService,
    private readonly inventory: InventoryService,
    private readonly games: GamesService,
  ) {}

  @Post('sessions/:id/end')
  @HttpCode(200)
  endSession(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto: WhyDto) {
    return this.control.endSession(userId, id, dto.why);
  }

  @Post('pcs/:name/out')
  @HttpCode(200)
  pcOut(@CurrentUser() { userId }: AuthUser, @Param('name') name: string, @Body() dto: WhyDto) {
    return this.control.pcOut(userId, name, dto.why);
  }

  @Post('pcs/:name/back')
  @HttpCode(200)
  pcBack(@CurrentUser() { userId }: AuthUser, @Param('name') name: string) {
    return this.control.pcBack(userId, name);
  }

  @Post('players/:id/block')
  @HttpCode(200)
  block(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto: WhyDto) {
    return this.control.block(userId, id, dto.why);
  }

  @Post('players/:id/unblock')
  @HttpCode(200)
  unblock(@CurrentUser() { userId }: AuthUser, @Param('id') id: string) {
    return this.control.unblock(userId, id);
  }

  /** Lets these people in. Each of them gets the mail "You're in!". */
  @Post('waitlist/approve')
  @HttpCode(200)
  async approve(@CurrentUser() { userId }: AuthUser, @Body() dto: ApproveDto) {
    await this.control.did(userId, 'waitlist.approve', null, {}, { people: dto.ids.length, ids: dto.ids.join(' ').slice(0, 2000) });
    return this.waitlist.approve({ ids: dto.ids });
  }

  /** For people without an account yet: Clerk sends them a link to sign up. */
  @Post('waitlist/invite')
  @HttpCode(200)
  async invite(@CurrentUser() { userId }: AuthUser, @Body() dto: InviteDto) {
    await this.control.did(userId, 'waitlist.invite', null, {}, { people: dto.emails.length });
    return this.waitlist.invite(dto.emails);
  }

  /** All pictures and descriptions once more, from the stores. */
  @Post('games/refresh')
  @HttpCode(200)
  async refresh(@CurrentUser() { userId }: AuthUser) {
    await this.control.did(userId, 'games.refresh', null);
    return this.games.syncAll();
  }

  /** Says which game an installed copy is, where the scan wasn't sure. */
  @Post('library/:id/game')
  @HttpCode(200)
  async game(@CurrentUser() { userId }: AuthUser, @Param('id') id: string, @Body() dto: GameDto) {
    await this.control.did(userId, 'library.game', null, { gameSlug: dto.game ?? null }, { install: id });
    await this.inventory.assign(id, dto.game ?? null);
    return { ok: true };
  }
}

@Module({ imports: [GamesModule, SessionsModule, SubscriptionsModule], controllers: [ReportController, ControlController], providers: [ReportsService, SystemService, ControlService] })
export class ConsoleModule {}
