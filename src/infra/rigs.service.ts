import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlanId, Prisma } from '@prisma/client';
import { tier } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { ms, retrying, type Tx } from '../prisma/sql';
import { StreamTokenService } from './stream-token.service';
import { VmPoolService } from './vm-pool.service';

export type RigProvider = 'managed' | 'kubevirt' | 'fixed' | 'simulated' | 'none';
/** A PC as the stream manager names it. `ready`: prepared, and nobody's session is being cleaned off it. */
export type ManagedPc = { name: string; tier: 'standard' | 'performance'; ready: boolean; ip?: string; note?: string; /** the server and the graphics card it is on */ node?: string; card?: string };
/** A PC the manager hasn't named for this long gets no new player. */
const UNSEEN_MS = 45_000;
/** One that is missing from its reports for this long is gone, and the game on it with it. */
const GONE_MS = 150_000;
export type FixedRig = { name: string; region: string; tier: PlanId; publicIp?: string; streamUrl: string };
type Wanted = { name: string; region: string; tier: PlanId; publicIp?: string; streamUrl?: string; available: boolean; note?: string; reclaim?: boolean };

/** How the player reaches a machine once it's up. */
export type RigAddress = { vmIp: string | null; vmNode: string | null; streamUrl: string | null };

/**
 * The FIXED_RIG setting: machines that are always on, with one seat each. One, or a list. For local development against
 * real VMs. Refused in production: these machines aren't restarted between players and can't be shut down.
 */
export function fixedRigs(raw: string | undefined, production: boolean): FixedRig[] {
  if (!raw?.trim()) return [];
  if (production) throw new Error('FIXED_RIG is for local development and is refused when NODE_ENV=production');
  let given: unknown;
  try {
    given = JSON.parse(raw);
  } catch {
    throw new Error('FIXED_RIG must be JSON: {"name":"…","region":"mumbai","tier":"performance","streamUrl":"ws://…"}, or a list of these');
  }
  const rigs = (Array.isArray(given) ? given : [given]) as Partial<FixedRig>[];
  for (const r of rigs) if (!r?.name || !r.region || !r.streamUrl || !(r.tier && r.tier in PlanId)) throw new Error('FIXED_RIG needs name, region, tier (a plan id) and streamUrl for each machine');
  if (new Set(rigs.map((r) => r.name)).size !== rigs.length) throw new Error('FIXED_RIG names the same machine twice');
  return rigs as FixedRig[];
}

/**
 * The machines players can get, one row each in "Rig". The row says who has the machine; KubeVirt is only told to start
 * and stop it. This service keeps the rows in step with the machines that really exist.
 */
@Injectable()
export class RigsService implements OnModuleInit {
  private readonly log = new Logger(RigsService.name);
  readonly provider: RigProvider;
  private readonly fixed: FixedRig[];
  private readonly warned = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly pool: VmPoolService,
    private readonly tokens: StreamTokenService,
    private readonly config: ConfigService,
  ) {
    const production = config.get('NODE_ENV') === 'production';
    this.fixed = fixedRigs(config.get<string>('FIXED_RIG'), production);
    if (this.fixed.length && pool.enabled) throw new Error('Set either FIXED_RIG or K8S_API_URL, not both');
    // the PCs in the cluster: the stream manager makes, prepares and resets them, and tells us which there are (take)
    const managed = config.get('RIG_SOURCE') === 'stream-manager';
    if (managed && (this.fixed.length || pool.enabled)) throw new Error('RIG_SOURCE=stream-manager goes neither with FIXED_RIG nor with K8S_API_URL');
    this.provider = this.fixed.length ? 'fixed' : managed ? 'managed' : pool.enabled ? 'kubevirt' : production ? 'none' : 'simulated';
  }

  async onModuleInit() {
    if (this.provider === 'none') this.log.error('No machines: set RIG_SOURCE=stream-manager. Until then nobody can join a queue.');
    if (this.provider === 'fixed') this.log.warn(`Fixed machines, one player each: ${this.fixed.map((r) => `${r.name} (${r.region}, ${r.tier})`).join(', ')}`);
    if (this.provider === 'simulated') this.log.warn('Simulated machines: the queue works, but there is no picture (set FIXED_RIG or K8S_API_URL)');
    await this.sync().catch((e) => this.log.error(`machines: ${(e as Error).message}`));
  }

  /** Machines are switched on per session; otherwise a session can be joined at once. */
  get boots() {
    return this.provider === 'kubevirt';
  }

  /** Is there any machine here that can run this plan, now or once someone leaves? */
  async serving(regionId: string) {
    // one that rests after a failed start is coming back
    const rigs = await this.prisma.rig.findMany({ where: { regionId, OR: [{ status: { not: 'offline' } }, { retryAt: { not: null } }] }, select: { tier: true } });
    return (plan: PlanId) => rigs.some((r) => tier(r.tier) >= tier(plan));
  }

  /** Another machine for a session whose own one failed. The caller holds the region's lock. */
  async pickFree(tx: Tx, regionId: string, plan: PlanId) {
    const free = await tx.$queryRaw<{ name: string; tier: PlanId }[]>`SELECT "name", "tier" FROM "Rig" WHERE "regionId" = ${regionId} AND "status" = 'free' ORDER BY "statusAt", "name" FOR NO KEY UPDATE`;
    const fit = free.filter((r) => tier(r.tier) >= tier(plan)).sort((a, b) => tier(a.tier) - tier(b.tier));
    return fit[0]?.name ?? null;
  }

  address(rig: { name: string; regionId: string; publicIp: string | null; streamUrl: string | null }, up?: { ip: string; node?: string }): RigAddress {
    const ip = rig.publicIp ?? up?.ip ?? null;
    if (rig.streamUrl) return { vmIp: ip, vmNode: up?.node ?? null, streamUrl: rig.streamUrl };
    if (!up) return { vmIp: ip, vmNode: null, streamUrl: null };
    return { vmIp: ip, vmNode: up.node ?? null, streamUrl: this.tokens.directUrl({ ip: up.ip, publicIp: rig.publicIp ?? undefined, vm: rig.name, region: rig.regionId }) };
  }

  /* ---------- rows ↔ machines ---------- */

  private async wanted(): Promise<Wanted[]> {
    if (this.fixed.length) return this.fixed.map((r) => ({ ...r, available: true }));
    if (this.provider === 'simulated') {
      const raw = this.config.get<string>('SIMULATED_RIGS')?.trim();
      const setup: Record<string, Partial<Record<PlanId, number>>> = raw
        ? (JSON.parse(raw) as Record<string, Partial<Record<PlanId, number>>>)
        : Object.fromEntries((await this.prisma.region.findMany({ where: { online: true } })).map((r) => [r.id, { performance: 1, standard: 1 }]));
      return Object.entries(setup).flatMap(([region, tiers]) => Object.entries(tiers).flatMap(([t, n]) => Array.from({ length: n ?? 0 }, (_, i) => ({ name: `sim-${region}-${t}-${i + 1}`, region, tier: t as PlanId, available: true }))));
    }
    if (this.provider === 'none' || this.provider === 'managed') return [];

    const vms = await this.pool.list();
    // a machine marked for a session that is over: whoever should have shut it down didn't get to it
    const over = new Set((await this.prisma.playSession.findMany({ where: { id: { in: vms.flatMap((v) => v.lease ?? []) }, status: { in: ['ended', 'failed'] } }, select: { id: true } })).map((s) => s.id));
    return vms.map((v) => ({
      name: v.name,
      region: v.region,
      tier: v.tier,
      publicIp: v.publicIp,
      available: v.stopped && !v.lease && !v.protected,
      note: v.protected ? 'protected (POOL_PROTECTED_VMS)' : v.lease ? 'marked for a session' : v.stopped ? undefined : `running outside the queue (${v.state})`,
      // sessions we know nothing about may belong to another installation on this cluster: only after 12 hours
      reclaim: !v.protected && !!v.lease && (over.has(v.lease) || v.leaseStale),
    }));
  }

  /** Bring the rows in line with the machines that exist. Never touches one that a player has. */
  async sync() {
    const wanted = await this.wanted();
    const regions = new Set((await this.prisma.region.findMany({ select: { id: true } })).map((r) => r.id));
    for (const w of wanted) {
      if (!regions.has(w.region)) {
        if (!this.warned.has(w.name)) this.log.warn(`${w.name}: unknown region "${w.region}" — add it to the Region table`);
        this.warned.add(w.name);
        continue;
      }
      const to = w.reclaim ? 'releasing' : w.available ? 'free' : 'offline';
      await this.prisma.$executeRaw`
        INSERT INTO "Rig" AS r ("name", "regionId", "tier", "provider", "status", "publicIp", "streamUrl", "note")
        VALUES (${w.name}, ${w.region}, ${w.tier}::"PlanId", ${this.provider}, ${to}::"RigStatus", ${w.publicIp ?? null}, ${w.streamUrl ?? null}, ${w.note ?? null})
        ON CONFLICT ("name") DO UPDATE SET
          "regionId" = EXCLUDED."regionId", "tier" = EXCLUDED."tier", "provider" = EXCLUDED."provider", "publicIp" = EXCLUDED."publicIp", "streamUrl" = EXCLUDED."streamUrl",
          "status" = CASE WHEN r."status" NOT IN ('free', 'offline') THEN r."status" WHEN EXCLUDED."status" = 'free' AND r."retryAt" > clock_timestamp() THEN 'offline' ELSE EXCLUDED."status" END,
          "statusAt" = CASE WHEN r."status" NOT IN ('free', 'offline') OR r."status" = EXCLUDED."status" OR (EXCLUDED."status" = 'free' AND r."retryAt" > clock_timestamp()) THEN r."statusAt" ELSE clock_timestamp() END,
          "note" = CASE WHEN r."retryAt" > clock_timestamp() OR r."status" = 'releasing' THEN r."note" ELSE EXCLUDED."note" END,
          "retryAt" = CASE WHEN r."retryAt" > clock_timestamp() THEN r."retryAt" END,
          "updatedAt" = clock_timestamp()`;
    }
    const names = wanted.map((w) => w.name);
    await this.prisma.$executeRaw`
      UPDATE "Rig" SET "status" = 'offline', "statusAt" = clock_timestamp(), "retryAt" = NULL, "note" = 'not in the pool any more', "updatedAt" = clock_timestamp()
      WHERE "status" = 'free' AND NOT ("name" = ANY(${names}::text[])) AND NOT (${this.provider} = 'managed' AND "provider" = 'managed' AND "seenAt" > clock_timestamp() - ${ms(UNSEEN_MS)})`;

    // A session that runs on a machine nobody is written on (started before this table existed).
    await this.prisma.$executeRaw`
      UPDATE "Rig" r SET "status" = 'in_use', "sessionId" = s."id", "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
      FROM "PlaySession" s WHERE s."vmName" = r."name" AND s."status" IN ('starting', 'running') AND r."status" IN ('free', 'offline')`;
    // The other way round: whoever had it is gone together with their account.
    await this.prisma.$executeRaw`
      UPDATE "Rig" r SET "status" = ${this.afterUse()}, "sessionId" = NULL, "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
      WHERE r."status" = 'in_use' AND NOT EXISTS (SELECT 1 FROM "PlaySession" s WHERE s."id" = r."sessionId" AND s."status" IN ('starting', 'running'))`;
    await this.prisma.$executeRaw`
      UPDATE "Rig" r SET "status" = 'free', "queueEntryId" = NULL, "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
      WHERE r."status" = 'held' AND NOT EXISTS (SELECT 1 FROM "QueueEntry" e WHERE e."id" = r."queueEntryId" AND e."status" = 'ready')`;
  }

  /**
   * The stream manager's list of its PCs, every few seconds. Who has a PC is decided here alone: one that a player has, or
   * that is being cleaned, only gets its time of day. Returns the regions that have a free one more, and the PCs that aren't empty.
   */
  async take(pcs: ManagedPc[], regionId: string): Promise<{ freed: string[]; busy: string[] }> {
    if (this.provider !== 'managed') throw new Error('RIG_SOURCE is not stream-manager');
    const list = pcs.map((p) => ({ name: p.name, tier: p.tier, ready: p.ready, ip: p.ip ?? null, note: p.note?.slice(0, 300) ?? null, node: p.node ?? null, card: p.card ?? null, url: this.tokens.directUrl({ vm: p.name, region: regionId, ip: '' }) }));
    const rows = await retrying(() => this.prisma.$queryRaw<{ name: string; regionId: string; status: string; was: string | null }[]>`
      WITH said AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(list)}::jsonb) AS x("name" text, "tier" text, "ready" boolean, "ip" text, "note" text, "url" text, "node" text, "card" text)),
      was AS (SELECT r."name", r."status" FROM "Rig" r WHERE r."name" IN (SELECT "name" FROM said) ORDER BY r."name" FOR NO KEY UPDATE),
      put AS (
        INSERT INTO "Rig" AS r ("name", "regionId", "tier", "provider", "status", "publicIp", "streamUrl", "note", "node", "card", "seenAt")
        SELECT said."name", ${regionId}, said."tier"::"PlanId", 'managed', (CASE WHEN said."ready" AND said."ip" IS NOT NULL THEN 'free' ELSE 'offline' END)::"RigStatus", said."ip", said."url", said."note", said."node", said."card", clock_timestamp()
        FROM said LEFT JOIN was ON was."name" = said."name" ORDER BY said."name"
        ON CONFLICT ("name") DO UPDATE SET
          "regionId" = EXCLUDED."regionId", "tier" = EXCLUDED."tier", "provider" = 'managed', "streamUrl" = EXCLUDED."streamUrl", "publicIp" = COALESCE(EXCLUDED."publicIp", r."publicIp"), "node" = COALESCE(EXCLUDED."node", r."node"), "card" = COALESCE(EXCLUDED."card", r."card"), "seenAt" = clock_timestamp(),
          "status" = CASE WHEN r."status" NOT IN ('free', 'offline') THEN r."status" WHEN EXCLUDED."status" = 'free' AND r."retryAt" > clock_timestamp() THEN 'offline' ELSE EXCLUDED."status" END,
          "statusAt" = CASE WHEN r."status" NOT IN ('free', 'offline') OR r."status" = EXCLUDED."status" OR (EXCLUDED."status" = 'free' AND r."retryAt" > clock_timestamp()) THEN r."statusAt" ELSE clock_timestamp() END,
          "note" = CASE WHEN r."retryAt" > clock_timestamp() OR r."status" = 'releasing' THEN r."note" ELSE EXCLUDED."note" END,
          "retryAt" = CASE WHEN r."retryAt" > clock_timestamp() THEN r."retryAt" END, "updatedAt" = clock_timestamp()
        -- nothing new is written down three times a minute, not every few seconds
        WHERE r."seenAt" IS NULL OR r."seenAt" < clock_timestamp() - interval '15 seconds' OR r."provider" <> 'managed' OR r."tier" <> EXCLUDED."tier" OR r."streamUrl" IS DISTINCT FROM EXCLUDED."streamUrl" OR r."publicIp" IS DISTINCT FROM COALESCE(EXCLUDED."publicIp", r."publicIp")
          OR r."node" IS DISTINCT FROM COALESCE(EXCLUDED."node", r."node") OR r."card" IS DISTINCT FROM COALESCE(EXCLUDED."card", r."card")
          OR (r."status" IN ('free', 'offline') AND r."status" <> EXCLUDED."status")
        RETURNING r."name", r."status"::text AS status)
      SELECT said."name", ${regionId}::text AS "regionId", COALESCE(put.status, was."status"::text) AS status, was."status"::text AS was
      FROM said LEFT JOIN was ON was."name" = said."name" LEFT JOIN put ON put."name" = said."name"`);
    return {
      freed: [...new Set(rows.filter((r) => r.status === 'free' && r.was !== 'free').map((r) => r.regionId))],
      busy: rows.filter((r) => r.status !== 'free' && r.status !== 'offline').map((r) => r.name),
    };
  }

  /** Where a machine goes when its session is over: pool machines are shut down first, a fixed one is signed out and a managed one started as new first (LaunchService.wash). */
  private afterUse() {
    return Prisma.sql`(CASE WHEN "provider" IN ('managed', 'kubevirt', 'fixed') THEN 'releasing' ELSE 'free' END)::"RigStatus"`;
  }

  /** The session on this machine is over (inside the transaction that ends it). Returns the machine's name. */
  async release(tx: Tx, sessionId: string, failed?: string): Promise<string | null> {
    // each failed start doubles the rest: 2, 4, 8, 16, at most 30 minutes
    const [rig] = failed
      ? await tx.$queryRaw<{ name: string }[]>`
          UPDATE "Rig" SET "status" = ${this.afterUse()}, "sessionId" = NULL, "statusAt" = clock_timestamp(), "workUntil" = NULL, "updatedAt" = clock_timestamp(),
            "failures" = "failures" + 1, "retryAt" = clock_timestamp() + LEAST(power(2, "failures" + 1), 30) * interval '1 minute', "note" = ${failed.slice(0, 300)}
          WHERE "sessionId" = ${sessionId} RETURNING "name"`
      : await tx.$queryRaw<{ name: string }[]>`
          UPDATE "Rig" SET "status" = ${this.afterUse()}, "sessionId" = NULL, "statusAt" = clock_timestamp(), "workUntil" = NULL, "updatedAt" = clock_timestamp()
          WHERE "sessionId" = ${sessionId} RETURNING "name"`;
    return rig?.name ?? null;
  }

  /**
   * The team takes a machine out of service, or back in. Whoever plays on it plays on; the database keeps it from being free
   * (trigger rig_out_of_service). Back in service it is free as soon as it is named again. Null = there is no such machine.
   */
  async outOfService(tx: Tx, name: string, out: { why: string; by: string } | null): Promise<{ regionId: string; status: string } | null> {
    const [rig] = out
      ? await tx.$queryRaw<{ regionId: string; status: string }[]>`
          UPDATE "Rig" SET "outSince" = COALESCE("outSince", clock_timestamp()), "outWhy" = ${out.why}, "outBy" = ${out.by}, "updatedAt" = clock_timestamp(),
            "statusAt" = CASE WHEN "status" = 'free' THEN clock_timestamp() ELSE "statusAt" END
          WHERE "name" = ${name} RETURNING "regionId", "status"::text AS status`
      : await tx.$queryRaw<{ regionId: string; status: string }[]>`
          UPDATE "Rig" SET "outSince" = NULL, "outWhy" = NULL, "outBy" = NULL, "updatedAt" = clock_timestamp() WHERE "name" = ${name} RETURNING "regionId", "status"::text AS status`;
    return rig ?? null;
  }

  /* ---------- starting and stopping (KubeVirt) ---------- */

  /** Only one API process at a time talks to Kubernetes about a machine. */
  private async claim(name: string) {
    return (await this.prisma.$executeRaw`UPDATE "Rig" SET "workUntil" = clock_timestamp() + ${ms(15_000)} WHERE "name" = ${name} AND ("workUntil" IS NULL OR "workUntil" < clock_timestamp())`) === 1;
  }
  private unclaim(name: string) {
    return this.prisma.$executeRaw`UPDATE "Rig" SET "workUntil" = NULL WHERE "name" = ${name}`;
  }

  /**
   * One step towards a running machine; call it until there is an address. Any API process can carry on where another
   * one stopped. Null = not up yet (or another process is on it). Throws when the machine can't start.
   */
  async startStep(name: string, sessionId: string, userId: string) {
    if (!(await this.claim(name))) return null;
    try {
      return await this.pool.startStep(name, sessionId, userId);
    } finally {
      await this.unclaim(name).catch(() => {});
    }
  }

  /** It came up: earlier failed starts are forgotten. */
  started(tx: Tx, name: string) {
    return tx.$executeRaw`UPDATE "Rig" SET "failures" = 0, "retryAt" = NULL, "note" = NULL WHERE "name" = ${name} AND "failures" > 0`;
  }

  /** Shut down machines whose session is over, until they are really off. Returns the regions that have one free now. */
  async stopDue(): Promise<string[]> {
    if (!this.pool.enabled) return [];
    const due = await this.prisma.rig.findMany({ where: { status: 'releasing' }, select: { name: true, regionId: true } });
    const free = new Set<string>();
    await Promise.all(
      due.map(async ({ name, regionId }) => {
        if (!(await this.claim(name))) return;
        try {
          if (!(await this.pool.stopStep(name))) return;
          await this.prisma.$executeRaw`
            UPDATE "Rig" SET "status" = (CASE WHEN "retryAt" > clock_timestamp() THEN 'offline' ELSE 'free' END)::"RigStatus", "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
            WHERE "name" = ${name} AND "status" = 'releasing'`;
          free.add(regionId);
        } catch (e) {
          this.log.error(`stopping ${name}: ${(e as Error).message}`);
        } finally {
          await this.unclaim(name).catch(() => {});
        }
      }),
    );
    return [...free];
  }

  /** Running sessions whose machine went down under them. */
  async lost(): Promise<string[]> {
    if (this.provider === 'managed') {
      // a manager that says nothing at all is no reason to end a game; one that names all the others is
      const gone = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT s."id" FROM "PlaySession" s JOIN "Rig" r ON r."sessionId" = s."id", (SELECT max("seenAt") AS at FROM "Rig" WHERE "provider" = 'managed') newest
        WHERE s."status" = 'running' AND r."provider" = 'managed' AND newest.at > clock_timestamp() - ${ms(UNSEEN_MS)} AND r."seenAt" < newest.at - ${ms(GONE_MS)}`;
      return gone.map((s) => s.id);
    }
    if (!this.pool.enabled) return [];
    const up = (await this.pool.list()).filter((v) => !v.stopped).map((v) => v.name);
    const suspects = await this.prisma.playSession.findMany({ where: { status: 'running', vmName: { not: null, notIn: up }, rig: { provider: 'kubevirt' } }, select: { id: true, vmName: true } });
    const down = await Promise.all(suspects.map((s) => this.pool.isDown(s.vmName!)));
    return suspects.filter((_, i) => down[i]).map((s) => s.id);
  }
}
