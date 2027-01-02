import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ActivityLog } from '../activity/activity-log.service';
import { kafkaEnabled } from '../kafka/kafka.client';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

/**
 * ok: works. look: works, but somebody should look. down: doesn't work. off: not in use, on purpose.
 * unknown: nobody could tell us. That is said as it is: silence is never shown as "works".
 */
export type State = 'ok' | 'look' | 'down' | 'off' | 'unknown';
export type Part = { id: string; group: 'ours' | 'others'; name: string; what: string; state: State; says: string; /** the last time it was seen working */ at: string | null; facts: [string, string | number][] };
export type Series = { metric: Record<string, string>; value: [number, string] };
type Check = { service: string; okAt: Date | null; checked: number; repaired: number; open: number; detail: { open?: Record<string, number>; also?: Record<string, number> } | null; lastError: string | null };
type Messages = { source: string; last: Date | null; waiting: number; failed: number };

const NAMES = [
  'nimbus_part_ready', 'nimbus_part_wanted', 'nimbus_part_version', 'nimbus_node_ready', 'nimbus_storage_drives', 'nimbus_storage_volumes', 'nimbus_storage_mirrored', 'nimbus_job_success_timestamp_seconds',
  'nimbuz_manager_leading', 'nimbuz_abr_leading', 'cloudflared_tunnel_ha_connections', 'stunner_allocations_active', 'prometheus_remote_storage_queue_highest_sent_timestamp_seconds', 'nimbus_facts_read_timestamp_seconds', 'pg_database_size_bytes',
];
const MIN = 60_000;
/** How long a comparison with the other side may be back. Three of its turns (service-checks.ts). */
const CHECK_AGE: Record<string, number> = { clerk: 95 * MIN, razorpay: 35 * MIN, mail: 20 * MIN };

export type Tool = { name: string; what: string; url: string };
/** CONSOLE_TOOLS: where our other tools are, as a list of { name, what, url }. Only https: nothing else can hide behind a link. */
export function toolsOf(raw: string | undefined): Tool[] {
  try {
    const list = JSON.parse(raw?.trim() || '[]') as unknown;
    return Array.isArray(list) ? (list as Partial<Tool>[]).filter((t) => t?.name && /^https:\/\/[a-z0-9.-]+(\/|$)/.test(t.url ?? '')).map((t) => ({ name: String(t.name), what: String(t.what ?? ''), url: t.url! })) : [];
  } catch {
    return [];
  }
}

const iso = (d: Date | number | null | undefined) => (d ? new Date(d).toISOString() : null);

/** What is known about the numbers of our own parts, in a form that is easy to ask. */
export function numbers(series: Series[]) {
  const of = (name: string, want: Record<string, string> = {}) => series.filter((s) => s.metric.__name__ === name && Object.entries(want).every(([k, v]) => s.metric[k] === v));
  const values = (name: string, want?: Record<string, string>) => of(name, want).map((s) => Number(s.value[1])).filter(Number.isFinite);
  const most = (name: string, want?: Record<string, string>) => { const v = values(name, want); return v.length ? Math.max(...v) : null; };
  const least = (name: string, want?: Record<string, string>) => { const v = values(name, want); return v.length ? Math.min(...v) : null; };
  return { of, values, most, least };
}

/** So many copies run, so many should. */
export function copies(n: ReturnType<typeof numbers>, part: string): { state: State; ready: number | null; wanted: number | null } {
  const ready = n.most('nimbus_part_ready', { part }), wanted = n.most('nimbus_part_wanted', { part });
  if (ready === null || wanted === null) return { state: 'unknown', ready, wanted };
  return { state: ready >= wanted && wanted > 0 ? 'ok' : ready > 0 ? 'look' : 'down', ready, wanted };
}

/** Our books against somebody else's: the last look, and what is still different. */
export function compared(service: string, check: Check | undefined, now = Date.now()): { state: State; says: string } {
  if (!check) return { state: 'unknown', says: 'Never compared yet' };
  if (check.lastError) return { state: 'down', says: `The last look failed: ${check.lastError}` };
  if (!check.okAt) return { state: 'unknown', says: 'The first look is still to come' };
  if (now - check.okAt.getTime() > (CHECK_AGE[service] ?? 60 * MIN)) return { state: 'down', says: 'Not compared for too long' };
  if (check.open) return { state: 'look', says: `${check.open} thing${check.open > 1 ? 's' : ''} to decide: ${Object.entries(check.detail?.open ?? {}).map(([k, v]) => `${v} × ${k.replaceAll('_', ' ')}`).join(', ')}` };
  return { state: 'ok', says: 'Connected, and both sides agree' };
}

/** Is everything working? Read from the numbers our cluster collects every minute, from the database, and by asking. */
@Injectable()
export class SystemService {
  private last: { at: number; answer: Promise<{ at: string; numbersAt: string | null; parts: Part[]; tools: Tool[] }> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly events: ActivityLog,
  ) {}

  /** However many of us look: everything is asked at most every ten seconds. */
  now() {
    if (!this.last || Date.now() - this.last.at > 10_000) this.last = { at: Date.now(), answer: this.ask() };
    return this.last.answer;
  }

  private async ask() {
    const [series, checks, messages, mails, [db], site, redis] = await Promise.all([
      this.series().catch(() => null),
      this.prisma.$queryRaw<Check[]>`SELECT "service", "okAt", "checked", "repaired", "open", "detail", "lastError" FROM "ServiceCheck"`,
      this.prisma.$queryRaw<Messages[]>`
        SELECT "source", max("receivedAt") AS "last", count(*) FILTER (WHERE "handledAt" IS NULL AND "nextAttemptAt" IS NOT NULL)::int AS "waiting", count(*) FILTER (WHERE "handledAt" IS NULL AND "nextAttemptAt" IS NULL)::int AS "failed" FROM "WebhookEvent" GROUP BY 1`,
      this.prisma.$queryRaw<{ last: Date | null; waiting: number; dead: number }[]>`SELECT max("sentAt") AS "last", count(*) FILTER (WHERE "status" IN ('pending', 'queued'))::int AS "waiting", count(*) FILTER (WHERE "status" = 'dead')::int AS "dead" FROM "MailLog"`,
      this.prisma.$queryRaw<{ bytes: number; connections: number; most: number }[]>`SELECT pg_database_size(current_database())::float8 AS "bytes", (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS "connections", current_setting('max_connections')::int AS "most"`,
      this.site(),
      this.redis.enabled ? this.redis.attempt((r) => r.ping()) : null,
    ]);
    const n = numbers(series ?? []);
    const check = (s: string) => checks.find((c) => c.service === s);
    const message = (s: string) => messages.find((m) => m.source === s);
    const parts: Part[] = [];
    const add = (group: Part['group'], id: string, name: string, what: string, state: State, says: string, more: { at?: string | null; facts?: [string, string | number | null | undefined | false][] } = {}) =>
      parts.push({ id, group, name, what, state, says, at: more.at ?? null, facts: (more.facts ?? []).filter((f): f is [string, string | number] => f[1] !== null && f[1] !== undefined && f[1] !== false) });
    const running = (part: string) => {
      const c = copies(n, part);
      return { ...c, says: c.state === 'unknown' ? 'No numbers about it' : `${c.ready} of ${c.wanted} ${c.wanted === 1 ? 'copy runs' : 'copies run'}` };
    };
    const ours = (id: string, name: string, what: string, part: string, facts: [string, string | number | null][] = []) => {
      const c = running(part);
      add('ours', id, name, what, c.state, c.says, { facts });
    };

    add('ours', 'website', 'Website', 'playnimbuz.com, asked from our cluster', site ? (site.ok ? 'ok' : 'down') : 'unknown', site ? (site.ok ? `Answers in ${site.ms} ms` : site.says) : 'SITE_URL is not set', { at: site?.ok ? iso(Date.now()) : null });
    ours('api', 'API', 'Everything the website and the PCs ask', 'nimbus-api', [['Version', n.of('nimbus_part_version', { part: 'nimbus-api' })[0]?.metric.version ?? null]]);

    const backup = n.most('nimbus_job_success_timestamp_seconds', { job_name: 'nimbus-api-backup' });
    const backupAge = backup === null ? null : Date.now() - backup * 1000;
    const data = running('nimbus-api-postgres');
    // it has just answered: whatever the numbers say, it isn't down
    const fine = data.state === 'down' || data.state === 'unknown' ? 'ok' : data.state;
    add('ours', 'database', 'Database', 'Players, sessions, payments: in our own cluster in Mumbai', backupAge !== null && backupAge > 2 * 60 * MIN ? 'look' : fine, backupAge === null ? 'Answers. No number about the last backup' : backupAge > 2 * 60 * MIN ? 'Answers, but the hourly backup is late' : 'Answers, and every hour a tested backup is made', {
      at: iso(Date.now()), facts: [['Size', `${Math.round(db.bytes / 1_048_576)} MB`], ['Connections', `${db.connections} of ${db.most}`], ['Last backup', iso(backup && backup * 1000)]],
    });
    // two copies run, and exactly one of them does the work
    const manager = running('nimbuz-stream-manager'), leads = n.values('nimbuz_manager_leading'), led = !leads.length || leads.includes(1);
    add('ours', 'manager', 'Stream manager', 'Starts the PCs, gives them to players, makes them new', led ? manager.state : 'down', led ? manager.says : 'None of its copies is in charge: no PC is started or made new');
    ours('abr', 'Picture control', 'Adapts every picture to the line (ABR)', 'nimbuz-abr-server');
    ours('relay', 'Media relay', 'Every picture, sound and key press goes through it', 'nimbus-media-relay-gw', [['Lines open', n.values('stunner_allocations_active').reduce((a, b) => a + b, 0)]]);
    ours('tunnel', 'Tunnel', "The API's way to the internet, through Cloudflare", 'cloudflared', [['Connections', n.values('cloudflared_tunnel_ha_connections').reduce((a, b) => a + b, 0)]]);

    const drives = [n.least('nimbus_storage_drives', { what: 'online' }), n.most('nimbus_storage_drives', { what: 'all' })];
    const volumes = [n.values('nimbus_storage_volumes', { what: 'working' }).reduce((a, b) => a + b, 0), n.values('nimbus_storage_volumes', { what: 'all' }).reduce((a, b) => a + b, 0)];
    const mirrors = [n.least('nimbus_storage_mirrored', { what: 'complete' }), n.most('nimbus_storage_mirrored', { what: 'all' })];
    const storageKnown = drives[0] !== null && drives[1] !== null && volumes[1] > 0;
    const storageFine = storageKnown && drives[0] === drives[1] && volumes[0] === volumes[1] && mirrors[0] === mirrors[1];
    add('ours', 'storage', 'Storage', 'Windows, the game library and the disks of the PCs (NVMesh)', !storageKnown ? 'unknown' : storageFine ? 'ok' : volumes[0] === volumes[1] ? 'look' : 'down', !storageKnown ? 'No numbers about it' : storageFine ? 'All drives online, all mirrors complete' : `${volumes[0]} of ${volumes[1]} volumes work, ${drives[0]} of ${drives[1]} drives online, ${mirrors[0]} of ${mirrors[1]} mirrors complete`, {
      facts: [['Drives', drives[1] !== null && `${drives[0]} of ${drives[1]}`], ['Volumes', volumes[1] > 0 && `${volumes[0]} of ${volumes[1]}`]],
    });
    for (const [kind, name, what] of [['pcs', 'Gaming servers', 'The servers with the graphics cards and the players\' PCs'], ['base', 'Base servers', 'API, database, manager, relay'], ['storage', 'Storage servers', 'Hold the game library and Windows']] as const) {
      const all = n.values('nimbus_node_ready', { kind });
      const up = all.filter((v) => v === 1).length;
      add('ours', `servers-${kind}`, name, what, !all.length ? 'unknown' : up === all.length ? 'ok' : up ? 'look' : 'down', all.length ? `${up} of ${all.length} work` : 'No numbers about them', {});
    }

    for (const [id, name, what] of [['clerk', 'Clerk', 'Sign-in and accounts'], ['razorpay', 'Razorpay', 'Payments'], ['mail', 'Mail', "Receipts and notices, through Oracle's mail service"]] as const) {
      const c = check(id), m = message(id), r = compared(id, c);
      const waiting = id === 'mail' ? mails[0].waiting : m?.waiting ?? 0, failed = id === 'mail' ? mails[0].dead : m?.failed ?? 0;
      const state: State = failed && r.state === 'ok' ? 'look' : r.state;
      add('others', id, name, what, state, failed && r.state === 'ok' ? `${failed} ${id === 'mail' ? 'mail' : 'message'}${failed === 1 ? '' : 's'} given up: somebody has to look` : r.says, {
        at: iso(c?.okAt), facts: [[id === 'mail' ? 'Last mail out' : 'Last message in', iso(id === 'mail' ? mails[0].last : m?.last)], ['Compared', c?.checked], ['Put right', c?.repaired], ['Waiting', waiting]],
      });
    }
    const sent = n.of('prometheus_remote_storage_queue_highest_sent_timestamp_seconds').filter((s) => /grafana\.net/.test(s.metric.url ?? '')).map((s) => Number(s.value[1]) * 1000);
    const sentAt = sent.length ? Math.max(...sent) : null;
    add('others', 'grafana', 'Grafana', 'Charts, logs and alarms', sentAt === null ? 'unknown' : Date.now() - sentAt < 5 * MIN ? 'ok' : 'down', sentAt === null ? 'No number about what we send there' : Date.now() - sentAt < 5 * MIN ? 'Gets our numbers all the time' : 'Has got nothing for more than five minutes', { at: iso(sentAt) });
    const cache = this.redis.state, stream = this.events.stream;
    add('others', 'upstash', 'Upstash', 'Rate limits and short-lived answers, shared by all copies of the API', !this.redis.enabled ? 'off' : redis ? 'ok' : 'down', !this.redis.enabled ? 'Not connected on live: each copy of the API counts for itself' : redis ? 'Connected, answers' : `Doesn't answer${cache?.problem ? ` (${cache.problem})` : ''}. The API goes on without it`, {
      at: redis ? iso(Date.now()) : iso(cache?.okAt), facts: [['Answers in', typeof cache?.ms === 'number' && `${cache.ms} ms`]],
    });
    const kafka = kafkaEnabled(this.config);
    add('others', 'confluent', 'Confluent', 'Hands on what happens in sessions, in order', !kafka ? 'off' : this.events.onTopic ? 'ok' : 'down', !kafka ? 'Not connected on live: the API does this work itself' : this.events.onTopic ? 'Connected: messages go there and come back' : `Can't be reached${stream?.problem ? ` (${stream.problem})` : ''}. The API does its work itself`, {
      at: kafka ? iso(stream?.okAt) : null, facts: [['Takes a message in', typeof stream?.ms === 'number' && `${stream.ms} ms`], ['Not read yet', this.events.onTopic && stream?.lag]],
    });
    add('others', 'neon', 'Neon', 'The database of our test system', 'off', "Only for localhost, on purpose: customers' data stays in our own cluster");

    const read = n.most('nimbus_facts_read_timestamp_seconds');
    return { at: new Date().toISOString(), numbersAt: iso(read && read * 1000), parts, tools: toolsOf(this.config.get<string>('CONSOLE_TOOLS')) };
  }

  private async series(): Promise<Series[]> {
    const base = this.config.get<string>('NUMBERS_URL');
    if (!base) return [];
    const res = await fetch(`${base}/api/v1/query?query=${encodeURIComponent(`{__name__=~"${NAMES.join('|')}"}`)}`, { signal: AbortSignal.timeout(5_000) });
    return ((await res.json()) as { data?: { result?: Series[] } }).data?.result ?? [];
  }

  /** The front page as a visitor gets it. */
  private async site() {
    const url = this.config.get<string>('SITE_URL');
    if (!url) return null;
    const from = Date.now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { 'user-agent': 'nimbus-api (is the website there?)' } });
      await res.arrayBuffer();
      return { ok: res.ok, ms: Date.now() - from, says: `Answers with ${res.status}` };
    } catch (e) {
      return { ok: false, ms: Date.now() - from, says: `Doesn't answer: ${(e as Error).message}` };
    }
  }
}
