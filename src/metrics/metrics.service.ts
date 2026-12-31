import { timingSafeEqual } from 'node:crypto';
import {
  CallHandler,
  Controller,
  ExecutionContext,
  Get,
  Global,
  Headers,
  Injectable,
  Module,
  NestInterceptor,
  NotFoundException,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import type { Request, Response } from 'express';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { finalize } from 'rxjs';
import { Public } from '../auth/auth';
import { PrismaService } from '../prisma/prisma.service';
import { PlaySessionMetrics } from './play-session.metrics';

/** Prometheus metrics, scraped by Grafana Alloy (deploy/grafana) and shipped to Grafana Cloud. */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequests = new Counter({ name: 'nimbus_http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [this.registry] });
  readonly httpDuration = new Histogram({ name: 'nimbus_http_request_duration_seconds', help: 'HTTP request latency', labelNames: ['method', 'route'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [this.registry] });

  readonly mailQueued = new Counter({ name: 'nimbus_mail_queued_total', help: 'Emails added to the outbox', registers: [this.registry] });
  readonly mailSent = new Counter({ name: 'nimbus_mail_sent_total', help: 'Emails accepted by OCI', labelNames: ['transport'], registers: [this.registry] });
  readonly mailFailed = new Counter({ name: 'nimbus_mail_failed_total', help: 'Email send failures (final=true: gave up)', labelNames: ['transport', 'final'], registers: [this.registry] });
  readonly mailSendSeconds = new Histogram({ name: 'nimbus_mail_send_seconds', help: 'Time to hand an email to OCI', labelNames: ['transport'], buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10], registers: [this.registry] });
  readonly mailOutboxPending = new Gauge({ name: 'nimbus_mail_outbox_pending', help: 'Emails waiting to be sent or retried', registers: [this.registry] });
  readonly mailOutboxDead = new Gauge({ name: 'nimbus_mail_outbox_dead', help: 'Emails that failed every retry', registers: [this.registry] });

  readonly payments = new Counter({ name: 'nimbus_payments_total', help: 'Razorpay payment outcomes', labelNames: ['outcome', 'plan'], registers: [this.registry] });
  readonly webhooks = new Counter({ name: 'nimbus_razorpay_webhooks_total', help: 'Razorpay webhooks received', labelNames: ['event', 'result'], registers: [this.registry] });
  readonly waitlist = new Counter({ name: 'nimbus_waitlist_events_total', help: 'Waitlist reservations / failures / approvals', labelNames: ['event'], registers: [this.registry] });
  readonly turnstile = new Counter({ name: 'nimbus_turnstile_checks_total', help: 'Cloudflare Turnstile verifications', labelNames: ['result'], registers: [this.registry] });

  readonly queuePlayers = new Gauge({ name: 'nimbus_queue_players', help: 'Players in line', labelNames: ['region', 'line'], registers: [this.registry] });
  readonly rigs = new Gauge({ name: 'nimbus_rigs', help: 'Machines by state', labelNames: ['region', 'status'], registers: [this.registry] });
  readonly queueWait = new Histogram({ name: 'nimbus_queue_assigned_wait_seconds', help: 'From joining the line to getting a machine', labelNames: ['line'], buckets: [1, 5, 30, 60, 300, 900, 1800, 3600, 7200], registers: [this.registry] });
  readonly sessionsEnded = new Counter({ name: 'nimbus_sessions_ended_total', help: 'Sessions by the reason they ended', labelNames: ['reason'], registers: [this.registry] });
  readonly rigStart = new Histogram({ name: 'nimbus_rig_start_seconds', help: 'Time for a machine to start', buckets: [5, 15, 30, 60, 90, 120, 180, 300], registers: [this.registry] });
  readonly activity = new Counter({ name: 'nimbus_activity_events_total', help: 'Queue and session events handed on', labelNames: ['result'], registers: [this.registry] });
  readonly activityWaiting = new Gauge({ name: 'nimbus_activity_waiting', help: 'Events not yet handed on', registers: [this.registry] });
  readonly activityOldest = new Gauge({ name: 'nimbus_activity_oldest_seconds', help: 'Age of the oldest event not yet handed on', registers: [this.registry] });

  readonly events = new Counter({ name: 'nimbus_events_total', help: 'Everything in the activity log by type: sign-ups, logins, queue, sessions, payments, crashes, tampering', labelNames: ['type'], registers: [this.registry] });
  readonly tamper = new Counter({ name: 'nimbus_tamper_attempts_total', help: 'Signatures and stream passes that were not genuine, each one counted', labelNames: ['type', 'reason'], registers: [this.registry] });

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: 'nimbus_' });
  }
}

@Injectable()
class HttpMetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}
  intercept(ctx: ExecutionContext, next: CallHandler) {
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    // route pattern (/v1/sessions/:id), not the raw URL, to keep label cardinality low
    const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
    const stop = this.metrics.httpDuration.startTimer({ method: req.method, route });
    return next.handle().pipe(
      finalize(() => {
        stop();
        this.metrics.httpRequests.inc({ method: req.method, route, status: String(res.statusCode) });
      }),
    );
  }
}

/** GET /metrics — Prometheus text format. Requires `Authorization: Bearer $METRICS_TOKEN` when set; 404 when METRICS_TOKEN is unset in production. */
@Controller()
class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
    private readonly play: PlaySessionMetrics,
  ) {}

  @Public()
  @Get('metrics')
  async scrape(@Headers('authorization') auth: string | undefined, @Res() res: Response) {
    const token = this.config.get<string>('METRICS_TOKEN');
    if (!token && process.env.NODE_ENV === 'production') throw new NotFoundException();
    if (token) {
      const given = Buffer.from(auth?.replace(/^Bearer\s+/i, '') ?? '');
      const want = Buffer.from(token);
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new UnauthorizedException();
    }
    await this.play.refresh();
    res.setHeader('Content-Type', this.metrics.registry.contentType);
    res.send(await this.metrics.registry.metrics());
  }
}

@Global()
@Module({
  controllers: [MetricsController],
  providers: [
    MetricsService,
    { provide: PlaySessionMetrics, useFactory: (prisma: PrismaService, metrics: MetricsService) => new PlaySessionMetrics(prisma, metrics.registry), inject: [PrismaService, MetricsService] },
    { provide: APP_INTERCEPTOR, useClass: HttpMetricsInterceptor },
  ],
  exports: [MetricsService],
})
export class MetricsModule {}
