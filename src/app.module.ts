import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule, ClerkAuthGuard, Public } from './auth/auth';
import { PlayerThrottlerGuard } from './common/throttler.guard';
import { GamesModule } from './games/games.module';
import { InfraModule } from './infra/infra.module';
import { LibraryModule } from './library/library.module';
import { InvoiceModule } from './invoices/invoice.service';
import { MailModule } from './mail/mail.service';
import { MetricsModule } from './metrics/metrics.service';
import { OutsideModule } from './outside/outside.module';
import { KafkaModule } from './kafka/kafka-link.service';
import { SharedRateLimit } from './redis/rate-limit';
import { RedisModule, RedisService } from './redis/redis.service';
import { TurnstileModule } from './common/turnstile.service';
import { PrismaModule, PrismaService } from './prisma/prisma.service';
import { ActivityModule } from './activity/activity-log.service';
import { ConsoleModule } from './console/console.module';
import { SessionsModule } from './sessions/sessions.module';
import { StatsModule } from './stats/stats.module';
import { StoresModule } from './stores/stores.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { TrafficModule } from './traffic/traffic.module';
import { UsersModule } from './users/users.module';

@Controller()
class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get('health')
  async health() {
    await this.prisma.$queryRaw`SELECT 1`;
    return { ok: true, time: new Date().toISOString() };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    RedisModule,
    // 120 requests a minute per player and route by default. Who comes near a limit is counted together by all copies of the API
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [{ ttl: 60_000, limit: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 120) }],
        ...(redis.enabled && { storage: new SharedRateLimit(redis) }),
      }),
    }),
    PrismaModule,
    MetricsModule,
    OutsideModule,
    KafkaModule,
    ActivityModule,
    InvoiceModule,
    MailModule,
    TurnstileModule,
    AuthModule,
    InfraModule,
    UsersModule,
    StoresModule,
    GamesModule,
    LibraryModule,
    SubscriptionsModule,
    StatsModule,
    SessionsModule,
    ConsoleModule,
    TrafficModule,
  ],
  controllers: [HealthController],
  providers: [
    // in this order: the rate limit counts per signed-in player
    { provide: APP_GUARD, useClass: ClerkAuthGuard },
    { provide: APP_GUARD, useClass: PlayerThrottlerGuard },
  ],
})
export class AppModule {}
