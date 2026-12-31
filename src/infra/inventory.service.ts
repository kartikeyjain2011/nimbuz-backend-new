import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Game, GameInstall, GameLauncher, InstallKind, InstallStatus, Prisma } from '@prisma/client';
import { GamesService, slugify } from '../games/games.service';
import { COMPANIONS, isLauncher, LAUNCHER_IDS, launchLink, libraryPath } from '../games/launch-links';
import { cleanTitle, kindOf, matchGame, type KnownGame } from '../games/titles';
import { PrismaService } from '../prisma/prisma.service';
import { retrying, type Tx } from '../prisma/sql';

/** One installed copy, as the launcher's own records on the machine describe it (deploy/agent/nimbuz-library.ps1). */
export type ScannedGame = {
  launcher: GameLauncher;
  productId: string;
  namespace?: string;
  appName?: string;
  title: string;
  /** the launcher says it belongs to another game */
  addon?: boolean;
  /** from the root of the library, without a drive letter */
  path: string;
  program?: string | null;
  version?: string | null;
  sizeBytes?: number | null;
  /** the download never finished */
  incomplete?: boolean;
  /** its anti-cheat closes it on a virtual machine */
  refusesVm?: boolean;
  /** ea | ubisoft | rockstar */
  needs?: string[];
};

export type LibraryReport = {
  schemaVersion: 4;
  vm: string;
  collectedAt: string;
  volume: { id: string; letter: string; label?: string | null; fileSystem?: string | null; sizeBytes?: number | null; freeBytes?: number | null };
  /** launchers whose records were read completely; only their games can turn out to be gone */
  stores: string[];
  games: ScannedGame[];
  unclaimed?: { path: string; sizeBytes?: number; why: string }[];
  /** what each launcher needs to work: { steam: true, ea: false, rockstar: true } */
  launchers: Record<string, boolean>;
};

const text = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const size = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** Everything the machine sent, checked. A report that isn't right as a whole is refused: half a list looks like deleted games. */
export function readReport(body: unknown): LibraryReport {
  const refuse = (what: string): never => {
    throw new BadRequestException(`Library report refused: ${what}`);
  };
  const b = (body ?? {}) as Partial<LibraryReport>;
  if (b.schemaVersion !== 4) refuse('written by an older scanner; update deploy/agent/nimbuz-library.ps1 on the machine');
  const vm = text(b.vm, 200) ?? refuse('no machine name');
  const at = Date.parse(b.collectedAt ?? '');
  if (!Number.isFinite(at)) refuse('no time');
  const v = b.volume;
  const id = text(v?.id, 100) ?? refuse('the library has no serial number');
  const letter = v?.letter?.trim().replace(/:.*$/, '').toUpperCase() ?? '';
  if (!/^[A-Z]$/.test(letter)) refuse('the library has no drive letter');
  if (!Array.isArray(b.games) || b.games.length > 5000) refuse('no list of games');
  if (!Array.isArray(b.stores)) refuse('it does not say which launchers were read');

  const seen = new Set<string>();
  const games = b.games!.map((g, i): ScannedGame => {
    const n = `game ${i + 1}`;
    if (!isLauncher(g?.launcher)) return refuse(`${n} has an unknown launcher`);
    const title = text(g.title) ?? refuse(`${n} has no title`);
    const path = libraryPath(g.path) ?? refuse(`${title}: its folder is not on the library`);
    const productId = text(g.productId, 64) ?? refuse(`${title} has no id`);
    const namespace = g.launcher === 'epic' ? (text(g.namespace, 64) ?? '') : '';
    const appName = g.launcher === 'epic' ? (text(g.appName, 64) ?? '') : '';
    if (!launchLink({ launcher: g.launcher, productId, namespace, appName })) refuse(`${title}: ids that ${g.launcher} doesn't use`);
    const key = `${g.launcher}|${namespace}|${productId}`;
    if (seen.has(key)) refuse(`${title} is listed twice`);
    seen.add(key);
    return {
      launcher: g.launcher,
      productId,
      namespace,
      appName,
      title,
      path,
      addon: g.addon === true,
      program: g.program ? libraryPath(g.program) : null,
      version: text(g.version, 100),
      sizeBytes: size(g.sizeBytes),
      incomplete: g.incomplete === true,
      refusesVm: g.refusesVm === true,
      needs: [...new Set((g.needs ?? []).filter((x) => x in COMPANIONS))].sort(),
    };
  });
  return {
    schemaVersion: 4,
    vm: vm as string,
    collectedAt: new Date(at).toISOString(),
    volume: { id: id as string, letter, label: text(v?.label), fileSystem: text(v?.fileSystem, 20), sizeBytes: size(v?.sizeBytes), freeBytes: size(v?.freeBytes) },
    stores: b.stores!.filter(isLauncher),
    games,
    unclaimed: (Array.isArray(b.unclaimed) ? b.unclaimed : []).slice(0, 500).map((u) => ({ path: String(u.path).slice(0, 500), sizeBytes: size(u.sizeBytes) ?? 0, why: String(u.why).slice(0, 300) })),
    launchers: Object.fromEntries(Object.entries(b.launchers ?? {}).map(([k, ok]) => [k, ok === true])),
  };
}

/** Can it be started? Complete, a real game, and every launcher it goes through works on the machine. */
export function installStatus(g: ScannedGame, kind: InstallKind, launchers: Record<string, boolean>): { status: InstallStatus; problem: string | null } {
  if (g.incomplete) return { status: 'incomplete', problem: "It isn't fully downloaded yet." };
  if (kind !== 'game' && kind !== 'demo') return { status: 'blocked', problem: 'Not a game that can be started by itself.' };
  if (g.refusesVm) return { status: 'blocked', problem: "Its anti-cheat doesn't allow cloud gaming PCs, so nobody can play it here." };
  const broken = [g.launcher, ...(g.needs ?? [])].find((l) => launchers[l] === false);
  if (broken) return { status: 'blocked', problem: `${broken === 'ea' ? 'The EA app' : (COMPANIONS[broken] ?? { steam: 'Steam', epic: 'Epic Games' }[broken] ?? broken)} isn't working on our machines yet.` };
  if (!g.program && g.launcher !== 'steam') return { status: 'blocked', problem: 'Its main program is missing.' };
  return { status: 'ready', problem: null };
}

/** This many games gone at once is more likely a disk or launcher problem than someone tidying up. */
const suspicious = (gone: number, had: number) => gone >= 4 && gone > had / 2;

type Plan = { install: Omit<Prisma.GameInstallCreateManyInput, 'id'>; key: string; newGame?: { slug: string; title: string; steamAppId: number | null } };

@Injectable()
export class InventoryService {
  private readonly log = new Logger(InventoryService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly games: GamesService,
    private readonly config: ConfigService,
  ) {}

  /** HMAC-SHA256(hex) of the raw body with INVENTORY_SECRET (falls back to STREAM_TOKEN_SECRET). */
  verify(rawBody: Buffer | undefined, signature: string | undefined) {
    const secret = this.config.get<string>('INVENTORY_SECRET') || this.config.get<string>('STREAM_TOKEN_SECRET');
    if (!secret || !rawBody || !signature) throw new UnauthorizedException('Missing signature');
    const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'));
    const given = Buffer.from(signature.replace(/^sha256=/, '').toLowerCase());
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new UnauthorizedException('Bad signature');
  }

  /**
   * Bring the database in line with what is on the disk. Running it twice changes nothing. Games that are gone are
   * marked, never deleted, because sessions and players' libraries point at them.
   */
  async ingest(body: unknown) {
    const r = readReport(body);
    const result = await retrying(() => this.prisma.$transaction((tx) => this.apply(tx, r), { timeout: 60_000 }));
    this.log.log(`library ${r.volume.id} on ${r.vm}: ${r.games.length} installed, ${result.created} new games, ${result.missing} gone, ${result.review} to review (${result.status})`);
    if (result.status === 'applied') void this.games.describe().catch((e) => this.log.warn(`artwork: ${(e as Error).message}`));
    return result;
  }

  private async apply(tx: Tx, r: LibraryReport) {
    // one report per library at a time
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'library:' + r.volume.id}, 0))`;
    const [before, games, last] = await Promise.all([
      tx.gameInstall.findMany({ where: { volumeId: r.volume.id } }),
      tx.game.findMany({ select: { slug: true, title: true, steamAppId: true } }),
      tx.inventoryReport.findFirst({ where: { volumeId: r.volume.id, status: { not: 'outdated' } }, orderBy: { receivedAt: 'desc' }, select: { status: true, hash: true, collectedAt: true } }),
    ]);
    const collectedAt = new Date(r.collectedAt);
    const known = new Map(before.map((i) => [keyOf(i), i]));
    const now = new Set(r.games.map(keyOf));
    const gone = before.filter((i) => i.status !== 'missing' && !now.has(keyOf(i)) && r.stores.includes(i.launcher));
    const hash = createHash('sha256').update(JSON.stringify([...r.games].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)))).digest('hex');

    const report = (status: string, n: { created: number; matched: number; missing: number }) =>
      tx.inventoryReport.create({
        data: {
          vm: r.vm,
          drive: `${r.volume.letter}:`,
          volumeId: r.volume.id,
          status,
          collectedAt,
          gameCount: r.games.length,
          failedStores: LAUNCHER_IDS.filter((l) => !r.stores.includes(l)),
          unclaimed: r.unclaimed as Prisma.InputJsonValue,
          hash,
          payload: r as unknown as Prisma.InputJsonValue,
          ...n,
        },
      });

    await this.volume(tx, r);
    const unchanged = { created: 0, matched: 0, missing: 0 };
    // a report that got stuck on its way must not undo a newer one
    if (last?.collectedAt && collectedAt < last.collectedAt) {
      await report('outdated', unchanged);
      return { ...unchanged, received: r.games.length, review: 0, status: 'outdated' as const };
    }
    const store = LAUNCHER_IDS.find((l) => suspicious(gone.filter((i) => i.launcher === l).length, before.filter((i) => i.launcher === l && i.status !== 'missing').length));
    const saidTwice = last?.status === 'held' && last.hash === hash && collectedAt > last.collectedAt!;
    if (store && !saidTwice) {
      this.log.error(`library ${r.volume.id}: ${gone.length} games are gone at once (${store}). Nothing was changed; the next scan has to say the same.`);
      await report('held', { ...unchanged, missing: gone.length });
      return { ...unchanged, missing: gone.length, received: r.games.length, review: 0, status: 'held' as const };
    }

    const plans = this.plan(r, known, games);
    const fresh = plans.flatMap((p) => p.newGame ?? []);
    if (fresh.length) await tx.game.createMany({ data: fresh, skipDuplicates: true });
    await this.write(tx, plans, collectedAt);
    if (gone.length) await tx.gameInstall.updateMany({ where: { id: { in: gone.map((i) => i.id) } }, data: { status: 'missing', missingSince: collectedAt, problem: 'It is no longer on the library.' } });
    await this.summarise(tx);

    const n = { created: fresh.length, matched: plans.filter((p) => p.install.gameSlug && !p.newGame).length, missing: gone.length };
    await report('applied', n);
    return { ...n, received: r.games.length, review: plans.filter((p) => p.install.review).length, status: 'applied' as const };
  }

  private async volume(tx: Tx, { volume: v, vm }: LibraryReport) {
    const data = { label: v.label, fileSystem: v.fileSystem, sizeBytes: big(v.sizeBytes), freeBytes: big(v.freeBytes), lastSeenAt: new Date() };
    await tx.gameVolume.upsert({ where: { id: v.id }, create: { id: v.id, ...data }, update: data });
    await tx.gameVolumeMount.upsert({
      where: { rigName_volumeId: { rigName: vm, volumeId: v.id } },
      create: { rigName: vm, volumeId: v.id, letter: v.letter },
      update: { letter: v.letter, lastSeenAt: new Date() },
    });
  }

  /** Which game each copy belongs to. What was decided before, by us or by a person, stays. */
  private plan(r: LibraryReport, known: Map<string, GameInstall>, catalogue: KnownGame[]): Plan[] {
    const games = [...catalogue];
    // Steam first: its ids are the surest way to tell games apart
    const order = [...r.games].sort((a, b) => LAUNCHER_IDS.indexOf(a.launcher) - LAUNCHER_IDS.indexOf(b.launcher) || a.title.localeCompare(b.title));
    return order.flatMap((g): Plan[] => {
      const kind = kindOf(g.title, g.addon === true);
      if (kind === 'tool') return [];
      const key = keyOf(g);
      const was = known.get(key);
      const install: Plan['install'] = {
        volumeId: r.volume.id,
        launcher: g.launcher,
        productId: g.productId,
        namespace: g.namespace ?? '',
        appName: g.appName ?? '',
        title: g.title,
        kind,
        launchLink: launchLink(g),
        path: g.path,
        program: g.program ?? null,
        version: g.version ?? null,
        sizeBytes: big(g.sizeBytes),
        needs: g.needs ?? [],
        ...installStatus(g, kind, r.launchers),
        gameSlug: was?.gameSlug ?? null,
        matchedBy: was?.matchedBy ?? null,
        review: was?.review ?? null,
        similar: was?.similar ?? [],
      };
      const decided = !!was && (was.gameSlug !== null || was.review !== null || was.matchedBy === 'person');
      if (decided || (kind !== 'game' && kind !== 'demo')) return [{ install, key }];

      const title = cleanTitle(g.title);
      const steamAppId = g.launcher === 'steam' ? Number(g.productId) : null;
      const m = matchGame(title, steamAppId, games);
      if (m.slug !== null) {
        // from now on that game is known by its Steam id too
        const game = games.find((x) => x.slug === m.slug)!;
        if (steamAppId && game.steamAppId === null) games.splice(games.indexOf(game), 1, { ...game, steamAppId });
        return [{ install: { ...install, gameSlug: m.slug, matchedBy: m.how }, key }];
      }
      const slug = slugify(title);
      // the same words with other spelling can end up with a slug that is taken: that is for a person, too
      if (m.how === 'conflict' || !slug || games.some((x) => x.slug === slug)) {
        return [{ install: { ...install, review: 'conflict', similar: m.similar.length ? m.similar : [slug] }, key }];
      }
      games.push({ slug, title, steamAppId });
      return [{ install: { ...install, gameSlug: slug, matchedBy: 'new', ...(m.similar.length && { review: 'same_family', similar: m.similar }) }, key, newGame: { slug, title, steamAppId } }];
    });
  }

  private async write(tx: Tx, plans: Plan[], at: Date) {
    const rows = plans.map(({ install: i }) => ({ ...i, id: randomUUID(), sizeBytes: i.sizeBytes == null ? null : String(i.sizeBytes) }));
    await tx.$executeRaw`
      INSERT INTO "GameInstall" AS g ("id", "volumeId", "gameSlug", "launcher", "productId", "namespace", "appName", "title", "kind", "launchLink", "path", "program", "version", "sizeBytes", "status", "problem", "needs", "matchedBy", "review", "similar", "firstSeenAt", "lastSeenAt")
      SELECT x."id", x."volumeId", x."gameSlug", x."launcher"::"GameLauncher", x."productId", x."namespace", x."appName", x."title", x."kind"::"InstallKind", x."launchLink", x."path", x."program", x."version", x."sizeBytes", x."status"::"InstallStatus", x."problem", x."needs", x."matchedBy", x."review", x."similar", ${at}, ${at}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x("id" text, "volumeId" text, "gameSlug" text, "launcher" text, "productId" text, "namespace" text, "appName" text, "title" text, "kind" text, "launchLink" text, "path" text, "program" text, "version" text, "sizeBytes" bigint, "status" text, "problem" text, "needs" text[], "matchedBy" text, "review" text, "similar" text[])
      ON CONFLICT ("volumeId", "launcher", "namespace", "productId") DO UPDATE SET
        "gameSlug" = EXCLUDED."gameSlug", "appName" = EXCLUDED."appName", "title" = EXCLUDED."title", "kind" = EXCLUDED."kind", "launchLink" = EXCLUDED."launchLink", "path" = EXCLUDED."path", "program" = EXCLUDED."program",
        "version" = EXCLUDED."version", "sizeBytes" = EXCLUDED."sizeBytes", "status" = EXCLUDED."status", "problem" = EXCLUDED."problem", "needs" = EXCLUDED."needs", "matchedBy" = EXCLUDED."matchedBy", "review" = EXCLUDED."review", "similar" = EXCLUDED."similar",
        "lastSeenAt" = EXCLUDED."lastSeenAt", "missingSince" = NULL, "updatedAt" = now()`;
    // a Steam copy tells which Steam app its game is
    await tx.$executeRaw`
      UPDATE "Game" SET "steamAppId" = i."productId"::int, "updatedAt" = now() FROM "GameInstall" i
      WHERE i."gameSlug" = "Game"."slug" AND i."launcher" = 'steam' AND i."kind" IN ('game', 'demo') AND "Game"."steamAppId" IS NULL AND length(i."productId") < 10`;
  }

  /** The columns on Game that say whether and how it is installed: a copy of its best install. */
  private async summarise(tx: Tx) {
    await tx.$executeRaw`
      WITH best AS (
        SELECT DISTINCT ON (i."gameSlug") i.*, m."letter" FROM "GameInstall" i
          LEFT JOIN LATERAL (SELECT "letter" FROM "GameVolumeMount" WHERE "volumeId" = i."volumeId" ORDER BY "lastSeenAt" DESC LIMIT 1) m ON true
        WHERE i."gameSlug" IS NOT NULL AND i."kind" IN ('game', 'demo') AND i."status" IN ('ready', 'blocked')
        ORDER BY i."gameSlug", i."status", (i."lastLaunchedAt" IS NULL), cardinality(i."needs"), i."launcher")
      UPDATE "Game" g SET "installed" = (b."id" IS NOT NULL), "launcher" = COALESCE(b."launcher"::text, g."launcher"),
        "launcherId" = COALESCE(CASE WHEN b."launcher" = 'epic' THEN b."appName" ELSE b."productId" END, g."launcherId"),
        "installDir" = COALESCE(b."letter" || ':\\' || b."path", g."installDir"), "installBytes" = COALESCE(b."sizeBytes", g."installBytes"), "inventorySeenAt" = COALESCE(b."lastSeenAt", g."inventorySeenAt"), "updatedAt" = now()
      FROM "Game" x LEFT JOIN best b ON b."gameSlug" = x."slug"
      WHERE g."slug" = x."slug" AND (g."installed" OR b."id" IS NOT NULL)
        AND (g."installed", g."launcher", g."installDir", g."installBytes", g."inventorySeenAt") IS DISTINCT FROM (b."id" IS NOT NULL, b."launcher"::text, b."letter" || ':\\' || b."path", b."sizeBytes", b."lastSeenAt")`;
  }

  /* ---------- for admins ---------- */

  /** The last scans, and everything a person should look at. */
  async overview() {
    const [volumes, reports, review, broken] = await Promise.all([
      this.prisma.gameVolume.findMany({ include: { mounts: true } }),
      this.prisma.inventoryReport.findMany({ orderBy: { receivedAt: 'desc' }, take: 10, omit: { payload: true } }),
      this.prisma.gameInstall.findMany({ where: { review: { not: null } }, orderBy: { title: 'asc' }, select: brief }),
      this.prisma.gameInstall.findMany({ where: { kind: { in: ['game', 'demo'] }, status: { not: 'ready' } }, orderBy: { title: 'asc' }, select: brief }),
    ]);
    return { volumes, reports, review, broken };
  }

  /** A person says which game an installed copy is: an existing one, or `null` for a new game of its own. */
  async assign(installId: string, slug: string | null) {
    await this.prisma.$transaction(async (tx) => {
      const i = await tx.gameInstall.findUnique({ where: { id: installId } });
      if (!i) throw new NotFoundException('Install not found');
      let game: Pick<Game, 'slug'> | null;
      if (slug) game = await tx.game.findUnique({ where: { slug }, select: { slug: true } });
      else {
        const title = cleanTitle(i.title);
        const own = `${slugify(title)}-${i.launcher}`;
        game = await tx.game.upsert({ where: { slug: own }, create: { slug: own, title }, update: {}, select: { slug: true } });
      }
      if (!game) throw new NotFoundException('Game not found');
      await tx.gameInstall.update({ where: { id: i.id }, data: { gameSlug: game.slug, matchedBy: 'person', review: null, similar: [] } });
      await this.summarise(tx);
    });
    return this.overview();
  }
}

const brief = { id: true, title: true, launcher: true, status: true, problem: true, review: true, similar: true, gameSlug: true, path: true } as const;
const keyOf = (g: { launcher: string; namespace?: string | null; productId: string }) => `${g.launcher}|${g.namespace ?? ''}|${g.productId}`;
const big = (n?: number | null) => (n == null ? null : BigInt(Math.round(n)));
