import { Global, Injectable, Logger, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(PrismaService.name);

  constructor() {
    super({
      adapter: new PrismaPg({
        connectionString: process.env.DATABASE_URL,
        max: Number(process.env.DB_POOL_MAX ?? 10),
        // Neon (serverless) can take a few seconds to wake from idle, and Singapore answers a query in ~75 ms from India
        connectionTimeoutMillis: 15_000,
        idleTimeoutMillis: 60_000,
        keepAlive: true,
      }),
      // interactive/batch transactions: wait longer to acquire a connection on cold starts
      transactionOptions: { maxWait: 10_000, timeout: 20_000 },
      // why the team blocked somebody, and who did, is for the team alone: no answer to a player ever contains it
      omit: { user: { blockedWhy: true, blockedBy: true } },
    });
  }

  async onModuleInit() {
    const started = Date.now();
    await this.$connect();
    const [{ zone }] = await this.$queryRaw<{ zone: string }[]>`SELECT current_setting('TimeZone') AS zone`; // also warms the pool, so the first request doesn't pay the cold start
    // Prisma sends times without a zone. Read in any other zone, every date would be hours off.
    if (!/^(utc|gmt|etc\/utc|zulu)$/i.test(zone)) throw new Error(`The database works in ${zone}, not UTC. Run: ALTER DATABASE … SET timezone TO 'UTC'`);
    this.log.log(`Database ready in ${Date.now() - started} ms`);
  }

  /** Last of all: requests and jobs that are still running need it. */
  async onApplicationShutdown() {
    await this.$disconnect();
  }
}

@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
