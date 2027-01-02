import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { ms } from '../prisma/sql';
import { reason } from './within';

export type Service = 'razorpay' | 'clerk' | 'mail';
/** One thing that isn't the same on both sides. Ends of ids only: this goes to the log and to the numbers. */
export type Difference = { kind: string; id?: string; at?: string; amount?: number; note?: string };
export type Look = {
  /** nothing was ever compared before: only tell, change nothing */
  first: boolean;
  /** the first look. What is older than this is only told, never booked */
  since: Date;
};
export type Found = { checked: number; repaired: number; /** still different: a person has to decide */ open: Difference[]; /** counts worth showing besides */ also?: Record<string, number> };
type Job = { service: Service; everyMs: number; look: (l: Look) => Promise<Found> };

/** The end of an id, as we write it into logs. */
export const tail = (id: string | null | undefined) => (id ? `…${id.slice(-6)}` : undefined);

/**
 * Messages get lost, whatever one does. So every so often our books are compared with the other side's, what is missing is
 * made up for, and the result is kept in "ServiceCheck", where /metrics reads it: an old `okAt` or something `open` is an alert.
 * However many API processes run, each look is done by one of them.
 */
@Injectable()
export class ServiceChecks implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('ServiceChecks');
  private readonly me = randomUUID();
  private readonly jobs: Job[] = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly running = new Set<Promise<unknown>>();
  private closing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  every(service: Service, everyMs: number, look: Job['look']) {
    this.jobs.push({ service, everyMs, look });
  }

  onApplicationBootstrap() {
    if (this.config.get('SERVICE_CHECKS') === 'false') return;
    // asked often, done only when it is due: whoever comes first takes the turn
    for (const job of this.jobs) this.again(job, 20_000 + Math.random() * 10_000);
  }

  private again(job: Job, wait: number) {
    if (this.closing) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const run = this.turn(job).catch((e) => this.log.error(`${job.service}: ${(e as Error).message}`)).finally(() => {
        this.running.delete(run);
        this.again(job, Math.min(job.everyMs, 30_000));
      });
      this.running.add(run);
    }, wait);
    timer.unref();
    this.timers.add(timer);
  }

  async onModuleDestroy() {
    this.closing = true;
    this.timers.forEach(clearTimeout);
    await Promise.all(this.running);
  }

  /** Does the look if it is due and nobody else is at it. */
  async turn(job: Job): Promise<Found | null> {
    const mine = await this.prisma.$executeRaw`
      INSERT INTO "WorkerLease" ("name", "holder", "until") VALUES (${`check:${job.service}`}, ${this.me}, clock_timestamp() + ${ms(job.everyMs)})
      ON CONFLICT ("name") DO UPDATE SET "holder" = EXCLUDED."holder", "until" = EXCLUDED."until" WHERE "WorkerLease"."until" < clock_timestamp()`;
    return mine === 1 ? this.look(job) : null;
  }

  async look({ service, look }: Pick<Job, 'service' | 'look'>): Promise<Found | null> {
    const [was] = await this.prisma.$queryRaw<{ since: Date; okAt: Date | null; lastError: string | null }[]>`
      INSERT INTO "ServiceCheck" ("service", "since", "startedAt") VALUES (${service}, clock_timestamp(), clock_timestamp())
      ON CONFLICT ("service") DO UPDATE SET "startedAt" = clock_timestamp() RETURNING "since", "okAt", "lastError"`;
    const first = !was.okAt;
    try {
      const { checked, repaired, open, also = {} } = await look({ first, since: was.since });
      const kinds: Record<string, number> = {};
      for (const d of open) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
      const detail = JSON.stringify({ open: kinds, also, examples: open.slice(0, 20) });
      await this.prisma.$executeRaw`
        UPDATE "ServiceCheck" SET "okAt" = clock_timestamp(), "checked" = ${checked}, "repaired" = "repaired" + ${repaired}, "open" = ${open.length}, "detail" = ${detail}::jsonb, "lastError" = NULL
        WHERE "service" = ${service}`;
      if (first || repaired || was.lastError) this.log.log(`${service}: ${first ? 'first look, nothing changed' : 'compared'}: ${checked} looked at, ${repaired} put right, ${open.length} to decide${open.length ? `: ${detail}` : ''}`);
      return { checked, repaired, open, also };
    } catch (e) {
      const why = reason(e);
      await this.prisma.$executeRaw`UPDATE "ServiceCheck" SET "lastError" = ${why} WHERE "service" = ${service}`.catch(() => {});
      this.log.warn(`${service}: couldn't look: ${why}`);
      return null;
    }
  }
}
