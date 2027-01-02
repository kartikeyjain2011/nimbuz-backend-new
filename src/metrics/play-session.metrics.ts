import { Injectable, Logger } from '@nestjs/common';
import { Gauge, type Registry } from 'prom-client';
import type { ActivityType } from '../activity/activity-log.service';
import { PrismaService } from '../prisma/prisma.service';

type Row = Record<string, string | number | null>;
type Labels = Record<string, string>;

const SESSION = ['session_id', 'game', 'region', 'vm'] as const;
/** A session that is over stays this long, so its final numbers are scraped a few times. After that Prometheus has them. */
const AFTERWARDS = '5 minutes';

/** Per session: [metric, column, what it is]. A number nobody measured is not exported; it isn't zero. */
const SESSION_NUMBERS = [
  ['nimbus_play_queue_wait_seconds', 'queue', 'From joining the line to getting a machine'],
  ['nimbus_play_boot_seconds', 'boot', 'The machine: from start to ready (0 for one that is always on)'],
  ['nimbus_play_connect_seconds', 'connect', 'From the machine being ready to the first picture on the screen'],
  ['nimbus_play_duration_seconds', 'played', "Time played, from the first picture to when the player was last there"],
  ['nimbus_play_started_timestamp_seconds', 'started', 'When the session was started (unix time)'],
  ['nimbus_play_ended_timestamp_seconds', 'ended', 'When the session ended (unix time)'],
  ['nimbus_play_ends_timestamp_seconds', 'ends', 'When it will end by itself: hours or trial minutes used up, or the longest session (unix time)'],
  ['nimbus_play_remaining_seconds', 'remaining', 'Until it ends by itself; once it is over, what the player has left of the month or the trial'],
  ['nimbus_play_target_fps', 'target_fps', 'Frame rate the machine is sending at'],
  ['nimbus_play_fps', 'fps', "Frames per second that arrived on the player's screen in the last interval"],
  ['nimbus_play_bitrate_kbps', 'kbps', "Bitrate that arrived in the player's browser"],
  ['nimbus_play_loss_percent', 'loss', "Packets lost on the way to the player's browser"],
  ['nimbus_play_ping_ms', 'ping', "Round trip between the player's browser and the machine"],
  ['nimbus_play_jitter_ms', 'jitter', 'Jitter in the browser'],
  ['nimbus_play_width_pixels', 'width', 'Width of the picture that arrived'],
  ['nimbus_play_height_pixels', 'height', 'Height of the picture that arrived'],
  ['nimbus_play_cpu_percent', 'cpu', 'Processor use of the machine (whole machine)'],
  ['nimbus_play_memory_percent', 'memory', 'Memory use of the machine'],
  ['nimbus_play_gpu_percent', 'gpu', 'Graphics card use'],
  ['nimbus_play_encoder_percent', 'encoder', 'Use of the video encoder on the graphics card'],
  ['nimbus_play_gpu_memory_mib', 'gpu_mem', 'Graphics memory in use'],
  ['nimbus_play_gpu_temperature_celsius', 'gpu_temp', 'Graphics card temperature, where the machine can read it'],
  ['nimbus_play_cpu_temperature_celsius', 'cpu_temp', 'Processor temperature, where the machine can read it'],
] as const;

/** Endings that are our doing: the PC, the lock on it, the picture or the game failed. Any other is the player's choice or their plan's limit. */
export const OUR_FAULT = ['seat_broken', 'seat_silent', 'boot_failed', 'never_connected', 'rig_lost', 'game_not_started'] as const;
/** `game_not_started` for these is the player's doing: nobody signed in, the account doesn't own it, or they closed it */
const PLAYERS_DOING = ['no_sign_in', 'not_owned', 'second_closed', 'store_closed', 'signed_out', 'other_game'];
const PERIODS = ['hour', 'today', 'week'] as const;
const SIZES = ['standard', 'performance'] as const;
/** out: the team took it out of service (console), on purpose. offline: not free, and nobody wanted that */
const PC_STATES = ['free', 'held', 'in_use', 'releasing', 'offline', 'out'] as const;
/**
 * Signs that somebody tampers. grave: one is enough for an alarm. light: happens on a good day too (an old tab, a stranger who calls the
 * address of our webhooks, a PC that was busy), so only many of them mean something.
 */
export const SIGNS = {
  'seat.broken': 'grave',
  'tamper.program_refused': 'grave',
  'tamper.machine_changed': 'grave',
  'tamper.game_mismatch': 'grave',
  'tamper.second_account': 'grave',
  'tamper.bad_signature': 'light',
  'tamper.bad_stream_pass': 'light',
  'tamper.reused_stream_pass': 'light',
  'tamper.clock_jump': 'light',
  'tamper.metric_gap': 'light',
} as const satisfies Partial<Record<ActivityType, 'grave' | 'light'>>;
const LATELY = `now() - interval '30 minutes'`;
const MIDNIGHT = `date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`;

/**
 * What is being played and waited for right now, one set of series per session. Read from the database when /metrics is
 * scraped, so every API process answers the same: use max by (session_id) in Grafana, not sum. Past sessions are in
 * "SessionReport"; only what is live is exported, so the number of series follows the players and not the history.
 */
@Injectable()
export class PlaySessionMetrics {
  private readonly log = new Logger(PlaySessionMetrics.name);
  private pending: Promise<void> | null = null;
  private readonly info: Gauge;
  private readonly numbers: Gauge[];
  private readonly waiting: Gauge;
  private readonly today: Gauge;
  private readonly signs: Gauge;
  private readonly over: Gauge;
  private readonly start: Gauge;
  private readonly started: Gauge;
  private readonly pcs: Gauge;
  private readonly readAt: Gauge;

  constructor(
    private readonly prisma: PrismaService,
    registry: Registry,
  ) {
    const registers = [registry];
    this.info = new Gauge({ name: 'nimbus_play_session_info', help: 'Always 1. What the session is: join it to the numbers by session_id', labelNames: [...SESSION, 'title', 'plan', 'status', 'launcher', 'resolution', 'codec', 'end_reason'], registers });
    this.numbers = SESSION_NUMBERS.map(([name, , help]) => new Gauge({ name, help, labelNames: SESSION, registers }));
    this.waiting = new Gauge({ name: 'nimbus_queue_wait_seconds', help: 'Players in line now: how long they have been waiting, or had waited when their turn came', labelNames: ['queue_id', 'region', 'plan', 'game', 'status'], registers });
    this.today = new Gauge({ name: 'nimbus_events_today', help: 'Entries in the activity log since midnight in India, by type (exact; nimbus_events_total is for rates)', labelNames: ['type'], registers });
    this.signs = new Gauge({ name: 'nimbus_tampering', help: 'Signs that somebody tampers, written down in the last 30 minutes. weight=grave: one is enough; weight=light: only many mean something', labelNames: ['type', 'weight'], registers });
    this.over = new Gauge({ name: 'nimbus_sessions_over', help: "Sessions that ended in the last hour, today (since midnight in India) and in the last 7 days, by reason. fault=ours: the PC, the lock on it, the picture or the game failed. why: what the start of the game said", labelNames: ['reason', 'why', 'fault', 'period'], registers });
    this.start = new Gauge({ name: 'nimbus_play_start_seconds', help: 'Last 24 hours. step=picture: from the start of a session to the first picture; step=game: from there until the game runs, with the sign-in to the store in it. share=half: half of the players waited less, share=most: 9 of 10', labelNames: ['step', 'share'], registers });
    this.started = new Gauge({ name: 'nimbus_play_start_sessions', help: 'Last 24 hours: sessions that were started, that got a picture, and whose game ran', labelNames: ['step'], registers });
    this.pcs = new Gauge({ name: 'nimbus_pcs', help: 'PCs by size and state, the way the queue sees them: only free ones are given to a player', labelNames: ['size', 'state'], registers });
    this.readAt = new Gauge({ name: 'nimbus_numbers_read_timestamp_seconds', help: 'When the numbers of the sessions, the queue and the PCs were last read from the database (unix time). They stay as they were when it does not answer', registers });
  }

  /** Refresh before a scrape. A slow database must not hold /metrics up for longer than 2 s: the last numbers are sent then. */
  refresh(): Promise<void> {
    this.pending ??= this.load()
      .catch((e: Error) => this.log.warn(`numbers of the last scrape are kept: ${e.message.split('\n').at(-1)}`))
      .finally(() => (this.pending = null));
    return Promise.race([this.pending, new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref())]);
  }

  private async load() {
    const [sessions, waiting, events, over, [start], pcs] = await Promise.all([
      this.prisma.$queryRawUnsafe<Row[]>(`
        SELECT s."id" AS session_id, s."gameSlug" AS game, s."regionId" AS region, COALESCE(s."vmName", '') AS vm,
          g."title", s."plan"::text, s."status"::text, COALESCE(s."launcher", g."launcher", '') AS launcher, COALESCE(s."endReason", '') AS end_reason,
          CASE WHEN v."width" IS NULL THEN '' ELSE v."width" || 'x' || v."height" END AS resolution, COALESCE(v."codec", '') AS codec,
          extract(epoch FROM q."readyAt" - q."createdAt")::float8 AS queue,
          extract(epoch FROM s."rigReadyAt" - s."startedAt")::float8 AS boot,
          extract(epoch FROM COALESCE(s."connectedAt", s."runningAt") - s."rigReadyAt")::float8 AS connect,
          extract(epoch FROM COALESCE(s."playedUntil", s."lastSeenAt") - s."runningAt")::float8 AS played,
          extract(epoch FROM s."startedAt")::float8 AS started, extract(epoch FROM s."endedAt")::float8 AS ended,
          CASE WHEN s."endedAt" IS NULL THEN extract(epoch FROM s."endsAt")::float8 END AS ends,
          CASE WHEN s."endedAt" IS NULL THEN GREATEST(0, extract(epoch FROM s."endsAt" - now()))::float8 ELSE s."secondsLeft" END AS remaining,
          COALESCE(v."targetFps", s."fps") AS target_fps, v."fps", v."bitrateKbps" AS kbps, v."lossPercent" AS loss, v."pingMs" AS ping, v."jitterMs" AS jitter, v."width", v."height",
          h."cpuPercent" AS cpu, h."memoryPercent" AS memory, h."gpuPercent" AS gpu, h."encoderPercent" AS encoder, h."gpuMemMiB" AS gpu_mem, h."gpuTempC" AS gpu_temp, h."cpuTempC" AS cpu_temp
        FROM "PlaySession" s
        JOIN "Game" g ON g."slug" = s."gameSlug"
        LEFT JOIN "QueueEntry" q ON q."id" = s."queueEntryId"
        LEFT JOIN LATERAL (SELECT * FROM "StreamSample" x WHERE x."sessionId" = s."id" AND x."at" > now() - interval '1 minute' ORDER BY x."at" DESC LIMIT 1) v ON true
        LEFT JOIN LATERAL (SELECT * FROM "HostSample" x WHERE x."sessionId" = s."id" AND x."at" > now() - interval '1 minute' ORDER BY x."at" DESC LIMIT 1) h ON true
        WHERE s."status" IN ('starting', 'running') OR s."endedAt" > now() - interval '${AFTERWARDS}'
        ORDER BY s."startedAt" DESC LIMIT 500`),
      this.prisma.$queryRaw<Row[]>`
        SELECT "id" AS queue_id, "regionId" AS region, "plan"::text, "gameSlug" AS game, "status"::text, extract(epoch FROM COALESCE("readyAt", now()) - "createdAt")::float8 AS seconds
        FROM "QueueEntry" WHERE "status" IN ('waiting', 'ready') ORDER BY "createdAt" LIMIT 500`,
      this.prisma.$queryRawUnsafe<{ type: string; today: number; lately: number }[]>(`
        SELECT "type", (count(*) FILTER (WHERE "at" >= ${MIDNIGHT}))::int AS today, (count(*) FILTER (WHERE "at" > ${LATELY}))::int AS lately
        FROM "PlayEvent" WHERE "at" >= LEAST(${MIDNIGHT}, ${LATELY}) GROUP BY "type"`),
      this.prisma.$queryRawUnsafe<{ reason: string; why: string; hour: number; today: number; week: number }[]>(`
        SELECT COALESCE(s."endReason", '') AS reason, CASE WHEN s."endReason" = 'game_not_started' THEN COALESCE(l."reason", '') ELSE '' END AS why,
          (count(*) FILTER (WHERE s."endedAt" > now() - interval '1 hour'))::int AS hour, (count(*) FILTER (WHERE s."endedAt" >= ${MIDNIGHT}))::int AS today, count(*)::int AS week
        FROM "PlaySession" s LEFT JOIN "GameLaunch" l ON l."sessionId" = s."id" WHERE s."endedAt" > now() - interval '7 days' GROUP BY 1, 2`),
      this.prisma.$queryRaw<Record<string, number | null>[]>`
        SELECT count(*)::int AS sessions, count(picture)::int AS pictures, count(game)::int AS games,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY picture)::float8 AS picture_half, percentile_cont(0.9) WITHIN GROUP (ORDER BY picture)::float8 AS picture_most,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY game)::float8 AS game_half, percentile_cont(0.9) WITHIN GROUP (ORDER BY game)::float8 AS game_most
        FROM (SELECT extract(epoch FROM "connectedAt" - "startedAt") AS picture, extract(epoch FROM "runningAt" - "connectedAt") AS game FROM "PlaySession" WHERE "startedAt" > now() - interval '24 hours') x`,
      this.prisma.$queryRaw<{ size: string; state: string; n: number }[]>`SELECT "tier"::text AS size, CASE WHEN "status" = 'offline' AND "outSince" IS NOT NULL THEN 'out' ELSE "status"::text END AS state, count(*)::int AS n FROM "Rig" WHERE "provider" <> 'simulated' GROUP BY 1, 2`,
    ]);

    for (const g of [this.info, this.waiting, this.today, this.signs, this.over, this.start, this.started, this.pcs, ...this.numbers]) g.reset();
    const labels = (row: Row, names: readonly string[]) => Object.fromEntries(names.map((n) => [n, String(row[n] ?? '')])) as Labels;
    for (const s of sessions) {
      this.info.set(labels(s, [...SESSION, 'title', 'plan', 'status', 'launcher', 'resolution', 'codec', 'end_reason']), 1);
      SESSION_NUMBERS.forEach(([, column], i) => s[column] !== null && this.numbers[i].set(labels(s, SESSION), Number(s[column])));
    }
    for (const q of waiting) this.waiting.set(labels(q, ['queue_id', 'region', 'plan', 'game', 'status']), Number(q.seconds));
    for (const e of events) if (e.today) this.today.set({ type: e.type }, e.today);
    for (const [type, weight] of Object.entries(SIGNS)) this.signs.set({ type, weight }, events.find((e) => e.type === type)?.lately ?? 0);
    // what has to stay at zero is there as a zero: an alert on it can tell "none" from "no numbers"
    for (const reason of OUR_FAULT) for (const period of PERIODS) this.over.set({ reason, why: '', fault: 'ours', period }, 0);
    for (const o of over) {
      const ours = (OUR_FAULT as readonly string[]).includes(o.reason) && !PLAYERS_DOING.includes(o.why);
      for (const period of PERIODS) this.over.set({ reason: o.reason, why: o.why, fault: ours ? 'ours' : 'none', period }, o[period]);
    }
    for (const step of ['picture', 'game']) for (const share of ['half', 'most']) if (start[`${step}_${share}`] !== null) this.start.set({ step, share }, Number(start[`${step}_${share}`]));
    for (const [step, n] of [['started', start.sessions], ['picture', start.pictures], ['game', start.games]] as const) this.started.set({ step }, Number(n));
    for (const size of SIZES) for (const state of PC_STATES) this.pcs.set({ size, state }, 0);
    for (const p of pcs) this.pcs.set({ size: p.size, state: p.state }, p.n);
    this.readAt.set(Date.now() / 1000);
  }
}
