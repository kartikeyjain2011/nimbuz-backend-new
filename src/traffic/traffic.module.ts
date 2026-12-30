import { ConflictException, Controller, Get, HttpCode, Module, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';
import { AdminGuard } from '../common/admin.guard';
import { TrafficService } from './traffic.service';
import type { Unit } from './traffic.sql';

class ReportDto {
  /** how far back */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(400) days?: number;
  /** the longest wait you find acceptable, in minutes, for `share` percent of the players */
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(240) waitMinutes?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(50) @Max(100) share?: number;
}

class HistoryDto {
  @IsOptional() @IsIn(['hour', 'day', 'week', 'month']) unit?: Unit;
  @IsOptional() @IsIn(['all', 'region', 'plan', 'game']) dimension?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(5000) take?: number;
}

/** When Nimbus is used and how many machines that takes, for the accounts in ADMIN_USER_IDS. */
@ApiTags('traffic')
@ApiBearerAuth()
@UseGuards(AdminGuard)
@Controller('infra/traffic')
export class TrafficController {
  constructor(private readonly traffic: TrafficService) {}

  /** Peak hours, busiest days, unique people, trend and machines needed, with how much data it rests on. */
  @Get()
  report(@Query() q: ReportDto) {
    return this.traffic.report({ days: q.days ?? 30, waitMinutes: q.waitMinutes ?? 5, share: q.share ?? 95 });
  }

  /** The stored numbers, newest first. Unique people belong to their own row: don't add them up. */
  @Get('history')
  history(@Query() q: HistoryDto) {
    return this.traffic.history({ unit: q.unit ?? 'day', dimension: q.dimension ?? 'all', from: q.from ? new Date(q.from) : undefined, to: q.to ? new Date(q.to) : undefined, take: q.take ?? 100 });
  }

  /** Work everything out again from the first day on. Sessions of deleted accounts are gone, so old numbers can get lower. */
  @Post('rebuild')
  @HttpCode(200)
  async rebuild() {
    const done = await this.traffic.refresh({ all: true });
    if (!done) throw new ConflictException('It is being worked out right now. Try again in a minute.');
    return done;
  }
}

@Module({ controllers: [TrafficController], providers: [TrafficService, AdminGuard], exports: [TrafficService] })
export class TrafficModule {}
