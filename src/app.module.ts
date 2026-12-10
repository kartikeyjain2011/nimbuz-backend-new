import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthModule, ClerkAuthGuard, Public } from './auth/auth';
import { GamesModule } from './games/games.module';
import { InfraModule } from './infra/infra.module';
import { LibraryModule } from './library/library.module';
import { MailModule } from './mail/mail.service';
import { MetricsModule } from './metrics/metrics.service';
import { TurnstileModule } from './common/turnstile.service';
import { PrismaModule, PrismaService } from './prisma/prisma.service';
import { SessionsModule } from './sessions/sessions.module';
import { StatsModule } from './stats/stats.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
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
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
    PrismaModule,
    MetricsModule,
    MailModule,
    TurnstileModule,
    AuthModule,
    InfraModule,
    UsersModule,
    GamesModule,
    LibraryModule,
    SubscriptionsModule,
    StatsModule,
    SessionsModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: ClerkAuthGuard },
  ],
})
export class AppModule {}
