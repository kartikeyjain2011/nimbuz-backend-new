import { timingSafeEqual } from 'node:crypto';
import {
  Controller,
  Get,
  Global,
  Headers,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  type NestModule,
  NotFoundException,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { Public } from '../auth/auth';
import { PrismaService } from '../prisma/prisma.service';
import { PlaySessionMetrics } from './play-session.metrics';
import { ServicesMetrics } from './services.metrics';

/** Prometheus metrics, scraped by Grafana Alloy (deploy/grafana) and shipped to Grafana Cloud. */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequests = new Counter({ name: 'nimbus_http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [this.registry] });
  readonly httpDuration = new Histogram({ name: 'nimbus_http_request_duration_seconds', help: 'HTTP request latency', labelNames: ['method', 'route'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [this.registry] });
  readonly httpPlayer = new Histogram({ name: 'nimbus_http_player_seconds', help: "What a player's browser waits for: every answer to the website, all routes together. Without the PCs' own questions, health checks and pages that stay open", buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [this.registry] });

  readonly mailQueued = new Counter({ name: 'nimbus_mail_queued_total', help: 'Emails added to the outbox', registers: [this.registry] });
  readonly mailSent = new Counter({ name: 'nimbus_mail_sent_total', help: 'Emails accepted by OCI', labelNames: ['transport'], registers: [this.registry] });
  readonly mailFailed = new Counter({ name: 'nimbus_mail_failed_total', help: 'Email send failures (final=true: gave up)', labelNames: ['transport', 'final'], registers: [this.registry] });
  readonly mailSendSeconds = new Histogram({ name: 'nimbus_mail_send_seconds', help: 'Time to hand an email to OCI', labelNames: ['transport'], buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10], registers: [this.registry] });
  readonly mailOutboxPending = new Gauge({ name: 'nimbus_mail_outbox_pending', help: 'Emails waiting to be sent or retried', registers: [this.registry] });
  readonly mailOutboxDead = new Gauge({ name: 'nimbus_mail_outbox_dead', help: 'Emails that failed every retry', registers: [this.registry] });

  readonly payments = new Counter({ name: 'nimbus_payments_total', help: 'Razorpay payment outcomes', labelNames: ['outcome', 'plan'], registers: [this.registry] });
  readonly messages = new Counter({ name: 'nimbus_service_messages_total', help: 'Messages from other services (razorpay, clerk): received, again (it was here before), handled, failed (tried again later), given_up', labelNames: ['service', 'event', 'result'], registers: [this.registry] });
  readonly waitlist = new Counter({ name: 'nimbus_waitlist_events_total', help: 'Waitlist reservations / failures / approvals', labelNames: ['event'], registers: [this.registry] });
  readonly turnstile = new Counter({ name: 'nimbus_turnstile_checks_total', help: 'Cloudflare Turnstile verifications', labelNames: ['result'], registers: [this.registry] });

  readonly queuePlayers = new Gauge({ name: 'nimbus_queue_players', help: 'Players in line', labelNames: ['region', 'line'], registers: [this.registry] });
  readonly rigs = new Gauge({ name: 'nimbus_rigs', help: 'Machines by state', labelNames: ['region', 'status'], registers: [this.registry] });
  readonly queueWait = new Histogram({ name: 'nimbus_queue_assigned_wait_seconds', help: 'From joining the line to getting a machine', labelNames: ['line'], buckets: [1, 5, 30, 60, 300, 900, 1800, 3600, 7200], registers: [this.registry] });
  readonly sessionsEnded = new Counter({ name: 'nimbus_sessions_ended_total', help: 'Sessions by the reason they ended', labelNames: ['reason'], registers: [this.registry] });
  readonly rigStart = new Histogram({ name: 'nimbus_rig_start_seconds', help: 'Time for a machine to start', buckets: [5, 15, 30, 60, 90, 120, 180, 300], registers: [this.registry] });
  readonly activity = new Counter({ name: 'nimbus_activity_events_total', help: 'Queue and session events handed on', labelNames: ['result'], registers: [this.registry] });
  readonly activityWaiting = new Gauge({ name: 'nimbus_activity_waiting', help: 'Events whose consequences (playtime, monthly hours) are still to be worked out', registers: [this.registry] });
  readonly activityOldest = new Gauge({ name: 'nimbus_activity_oldest_seconds', help: 'How long the oldest of them has been waiting', registers: [this.registry] });
  readonly activityUnpublished = new Gauge({ name: 'nimbus_activity_unpublished', help: 'Events Kafka has not got yet. They are handled all the same', registers: [this.registry] });

  // Upstash and Confluent, as this process sees them. Everything works without them, so they can be away without anybody noticing
  readonly linkUp = new Gauge({ name: 'nimbus_link_up', help: '1 = connected and answering right now (upstash: our question every 15 s; confluent: our message every minute, and we are in the group that reads)', labelNames: ['service'], registers: [this.registry] });
  readonly linkOkAt = new Gauge({ name: 'nimbus_link_ok_timestamp_seconds', help: 'When it last answered', labelNames: ['service'], registers: [this.registry] });
  readonly linkSeconds = new Gauge({ name: 'nimbus_link_seconds', help: 'How long the last answer took', labelNames: ['service'], registers: [this.registry] });
  readonly redisCommands = new Counter({ name: 'nimbus_redis_commands_total', help: 'Commands Upstash charges for', registers: [this.registry] });
  readonly kafkaMessages = new Counter({ name: 'nimbus_kafka_messages_total', help: 'Messages by topic: sent, not_sent, received', labelNames: ['topic', 'result'], registers: [this.registry] });
  readonly kafkaLag = new Gauge({ name: 'nimbus_kafka_lag', help: 'Messages on the topics this process reads that it has not read yet', labelNames: ['topic'], registers: [this.registry] });
  readonly kafkaConnections = new Gauge({ name: 'nimbus_kafka_connections', help: 'Open connections to Kafka. Confluent charges by them', registers: [this.registry] });

  readonly events = new Counter({ name: 'nimbus_events_total', help: 'Everything in the activity log by type: sign-ups, logins, queue, sessions, payments, crashes, tampering', labelNames: ['type'], registers: [this.registry] });
  readonly tamper = new Counter({ name: 'nimbus_tamper_attempts_total', help: 'Signatures and stream passes that were not genuine, each one counted', labelNames: ['type', 'reason'], registers: [this.registry] });

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: 'nimbus_' });
  }
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Counts every answer with the status it really had: also what a guard refused, and errors, which get their status last. */
@Injectable()
export class HttpMetrics implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}
  use(req: Request, res: Response, next: NextFunction) {
    const began = performance.now();
    // 'close' comes after the answer, and also when the other side hung up before it was complete
    res.once('close', () => {
      // route pattern (/v1/sessions/:id), not the raw URL, to keep label cardinality low
      const path = (req.route as { path?: string } | undefined)?.path;
      const route = path && !path.includes('*') ? path : 'unmatched';
      const method = METHODS.has(req.method) ? req.method : 'other';
      this.metrics.httpRequests.inc({ method, route, status: res.writableFinished ? String(res.statusCode) : 'hung_up' });
      // pages that stay open (server-sent events) say nothing about speed
      if (!res.writableFinished || req.headers.accept?.includes('text/event-stream')) return;
      const seconds = (performance.now() - began) / 1000;
      this.metrics.httpDuration.observe({ method, route }, seconds);
      if (route.startsWith('/v1/') && !route.startsWith('/v1/infra/')) this.metrics.httpPlayer.observe(seconds);
    });
    next();
  }
}

/** GET /metrics — Prometheus text format. Requires `Authorization: Bearer $METRICS_TOKEN` when set; 404 when METRICS_TOKEN is unset in production. */
@Controller()
class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
    private readonly play: PlaySessionMetrics,
    private readonly services: ServicesMetrics,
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
    await Promise.all([this.play.refresh(), this.services.refresh()]);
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
    { provide: ServicesMetrics, useFactory: (prisma: PrismaService, metrics: MetricsService) => new ServicesMetrics(prisma, metrics.registry), inject: [PrismaService, MetricsService] },
  ],
  exports: [MetricsService],
})
export class MetricsModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpMetrics).forRoutes('{*path}');
  }
}
