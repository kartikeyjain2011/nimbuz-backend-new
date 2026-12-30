import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Game, Prisma } from '@prisma/client';
import { current } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { COMPANIONS, LAUNCHERS } from './launch-links';
import { RawgService } from './rawg.service';
import { SteamStoreService } from './steam-store.service';

const DAY = 864e5;

export const slugify = (title: string) =>
  title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

export type Feed = 'popular' | 'new' | 'top' | 'upcoming';

/** For lists that include a game: without what only we need. */
export const publicGame = { omit: { installDir: true, executable: true, launcherId: true } } as const satisfies Prisma.GameDefaultArgs;

const installs = {
  where: { kind: { in: ['game', 'demo'] }, status: { not: 'missing' } },
  select: { launcher: true, status: true, problem: true, needs: true, sizeBytes: true, lastLaunchedAt: true },
  orderBy: [{ status: 'asc' }, { launcher: 'asc' }],
} as const satisfies Prisma.Game$installsArgs;
type WithInstalls = Game & { installs: Prisma.GameInstallGetPayload<{ select: (typeof installs)['select'] }>[] };

/**
 * A game as anyone may see it. `launchers` are the ones it can be started with right now; none = it can't be played, and
 * `problem` says why when it is on our disks anyway.
 * Folders, ids and launch links stay on our side.
 */
function shown({ installs, installDir: _dir, executable: _exe, launcherId: _id, ...game }: WithInstalls) {
  const ready = installs.filter((i) => i.status === 'ready');
  const one = new Map(ready.map((i) => [i.launcher, i]));
  return {
    ...game,
    plan: current(game.requiredPlan),
    problem: ready.length ? null : (installs[0]?.problem ?? null),
    launchers: [...one.values()].map((i) => ({ id: i.launcher, name: LAUNCHERS[i.launcher].name, needs: i.needs.map((n) => COMPANIONS[n]) })),
  };
}
export type ShownGame = ReturnType<typeof shown>;

@Injectable()
export class GamesService {
  private readonly log = new Logger(GamesService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly rawg: RawgService,
    private readonly config: ConfigService,
    private readonly steam: SteamStoreService,
  ) {}

  list(q: { search?: string; genre?: string; featured?: boolean; installed?: boolean; library?: boolean; take?: number; skip?: number }) {
    const where: Prisma.GameWhereInput = {
      ...(q.library && { installs: { some: installs.where } }),
      ...(q.installed !== undefined && { installed: q.installed }),
      ...(q.search && { title: { contains: q.search, mode: 'insensitive' } }),
      ...(q.genre && { genres: { has: q.genre } }),
      ...(q.featured !== undefined && { featured: q.featured }),
    };
    return Promise.all([
      this.prisma.game.findMany({ where, include: { installs }, orderBy: [{ installed: 'desc' }, { featured: 'desc' }, { rating: { sort: 'desc', nulls: 'last' } }, { slug: 'asc' }], take: q.take ?? 24, skip: q.skip ?? 0 }),
      this.prisma.game.count({ where }),
    ]).then(([items, total]) => ({ items: items.map(shown), total }));
  }

  /** One game as anyone may see it. */
  async view(slug: string) {
    const game = await this.get(slug);
    return shown({ ...game, installs: await this.prisma.gameInstall.findMany({ ...installs, where: { ...installs.where, gameSlug: game.slug } }) });
  }

  /** Once a library is known, only games that can be started from it can be played. */
  async assertPlayable(game: Pick<Game, 'slug' | 'title'>) {
    const [ready, libraries] = await Promise.all([this.prisma.gameInstall.count({ where: { gameSlug: game.slug, status: 'ready' } }), this.prisma.gameVolume.count()]);
    if (libraries && !ready) throw new ConflictException({ code: 'GAME_NOT_READY', message: `${game.title} isn't available to play right now. Pick a game from the library.` });
  }

  /** For the queue: what we already have is enough. Only a title we've never seen is looked up, so RAWG can't slow a player down. */
  async known(slug: string) {
    return (await this.prisma.game.findUnique({ where: { slug } })) ?? this.get(slug);
  }

  /** A game by slug; refreshed from RAWG at most once a day. Unknown slugs are imported from RAWG on first view. */
  async get(slug: string) {
    let game = await this.prisma.game.findUnique({ where: { slug } });
    if (!game) game = await this.importFromRawg(slug);
    if (!game) throw new NotFoundException('Game not found');
    if (!game.syncedAt || Date.now() - game.syncedAt.getTime() > DAY) {
      game = (await this.sync(game.slug, game.title).catch(() => null)) ?? game;
    }
    return game;
  }

  /** Pull everything RAWG + Steam know about a title into the DB. Curated fields (poster, logo, requiredPlan) are left alone. */
  async sync(slug: string, title: string) {
    const hit = await this.rawg.search(title);
    if (!hit) return this.fromSteam(slug, title);

    const [g, shots, steamAppId] = await Promise.all([this.rawg.details(hit.id), this.rawg.screenshots(hit.id), this.rawg.steamAppId(hit.id)]);
    const trailer = await this.rawg.trailer(hit.id, steamAppId);
    const existing = await this.prisma.game.findUnique({ where: { slug } });

    return this.prisma.game.update({
      where: { slug },
      data: {
        rawgId: hit.id,
        steamAppId,
        backdrop: existing?.backdrop ?? g?.background_image ?? undefined,
        trailer: existing?.trailer ?? trailer,
        about: g?.description_raw?.split(/\n\s*\n/).slice(0, 2).join('\n\n') || undefined,
        genres: g?.genres?.map((x) => x.name) ?? [],
        platforms: g?.platforms?.map((p) => p.platform.name) ?? [],
        developers: g?.developers?.map((d) => d.name) ?? [],
        publishers: g?.publishers?.map((p) => p.name) ?? [],
        rating: g?.rating,
        ratingsCount: g?.ratings_count,
        metacritic: g?.metacritic ?? undefined,
        releasedAt: g?.released ? new Date(g.released) : undefined,
        esrb: g?.esrb_rating?.name,
        screenshots: shots,
        syncedAt: new Date(),
      },
    });
  }

  /** No RAWG (or nothing there): Steam's store, by its app id or exactly the same title. Fills gaps only. */
  private async fromSteam(slug: string, title: string) {
    const g = await this.prisma.game.findUniqueOrThrow({ where: { slug } });
    const own = g.steamAppId ?? (await this.steam.find(title));
    const id = own ?? this.steam.known(title);
    const p = id ? await this.steam.page(id) : null;
    const list = (mine: string[], theirs?: string[]) => (mine.length ? mine : (theirs ?? []));
    return this.prisma.game.update({
      where: { slug },
      data: {
        syncedAt: new Date(),
        ...(p && {
          steamAppId: own,
          poster: g.poster ?? p.poster,
          backdrop: g.backdrop ?? p.backdrop,
          trailer: g.trailer ?? (await this.rawg.trailer(0, p.steamAppId)),
          about: g.about ?? p.about,
          genres: list(g.genres, p.genres),
          developers: list(g.developers, p.developers),
          publishers: list(g.publishers, p.publishers),
          screenshots: list(g.screenshots, p.screenshots),
          metacritic: g.metacritic ?? p.metacritic,
          releasedAt: g.releasedAt ?? p.releasedAt,
          // RAWG's own rating stays; Steam's moves with its reviews
          ...(g.rawgId === null && p.rating && { rating: p.rating, ratingsCount: p.ratingsCount }),
        }),
      },
    });
  }

  private describing?: Promise<number>;
  /** Pictures and texts for installed games that have none yet. One after another: the store is not ours to flood. */
  describe(): Promise<number> {
    this.describing ??= (async () => {
      const todo = await this.prisma.game.findMany({ where: { installs: { some: installs.where }, OR: [{ syncedAt: null }, { poster: null, syncedAt: { lt: new Date(Date.now() - DAY) } }] }, select: { slug: true, title: true } });
      let done = 0;
      for (const g of todo) {
        const r = await this.sync(g.slug, g.title).catch((e) => void this.log.warn(`artwork ${g.slug}: ${(e as Error).message}`));
        if (r?.poster) done++;
        await new Promise((next) => setTimeout(next, 400));
      }
      if (todo.length) this.log.log(`artwork: ${done} of ${todo.length} games found`);
      return done;
    })().finally(() => (this.describing = undefined));
    return this.describing;
  }

  private async importFromRawg(slug: string) {
    const g = await this.rawg.details(slug);
    if (!g?.name) return null;
    const ownSlug = slugify(g.name);
    const existing = await this.prisma.game.findUnique({ where: { slug: ownSlug } });
    if (existing) return existing;
    await this.prisma.game.create({ data: { slug: ownSlug, title: g.name, rawgId: g.id, backdrop: g.background_image ?? undefined, poster: g.background_image ?? undefined } });
    return this.sync(ownSlug, g.name);
  }

  /** Live RAWG lists, imported into the catalog so they get detail pages and can be played. */
  async feed(kind: Feed) {
    const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
    const now = Date.now();
    const params: Record<Feed, Record<string, string>> = {
      popular: { ordering: '-added', dates: `${iso(now - 3 * 365 * DAY)},${iso(now)}` },
      new: { ordering: '-added', dates: `${iso(now - 90 * DAY)},${iso(now)}` },
      top: { ordering: '-metacritic', metacritic: '85,100' },
      upcoming: { ordering: '-added', dates: `${iso(now)},${iso(now + 365 * DAY)}` },
    };
    const items = (await this.rawg.list(params[kind])).filter((g) => g.background_image);
    await Promise.all(
      items.map((g) =>
        this.prisma.game.upsert({
          where: { slug: slugify(g.name) },
          create: {
            slug: slugify(g.name),
            title: g.name,
            rawgId: g.id,
            poster: g.background_image!,
            backdrop: g.background_image!,
            genres: g.genres?.map((x) => x.name) ?? [],
            rating: g.rating,
            ratingsCount: g.ratings_count,
            releasedAt: g.released ? new Date(g.released) : undefined,
          },
          update: {},
        }),
      ),
    );
    return this.prisma.game.findMany({ where: { slug: { in: items.map((g) => slugify(g.name)) } }, ...publicGame });
  }

  /** Re-sync every catalog game (run daily via cron or POST /games/sync). */
  async syncAll() {
    const games = await this.prisma.game.findMany({ select: { slug: true, title: true } });
    let ok = 0;
    for (const g of games) {
      try {
        await this.sync(g.slug, g.title);
        ok++;
      } catch (e) {
        this.log.warn(`sync ${g.slug} failed: ${(e as Error).message}`);
      }
    }
    return { synced: ok, total: games.length };
  }

  /** Kinguin keys for the user's own Steam/Epic account. Falls back to search links without an API key. */
  async buyOptions(slug: string) {
    const game = await this.get(slug);
    const search = (p?: string) => `https://www.kinguin.net/listing?phrase=${encodeURIComponent(p ? `${game.title} ${p}` : game.title)}`;
    const fallback = { live: false, searchUrl: search(), offers: ['Steam', 'Epic Games'].map((platform) => ({ platform, region: 'Global', url: search(platform) })) };

    const key = this.config.get<string>('KINGUIN_API_KEY');
    if (!key) return fallback;
    try {
      const res = await fetch(`https://gateway.kinguin.net/esa/api/v1/products?${new URLSearchParams({ name: game.title, limit: '50', sortBy: 'price', sortType: 'asc' })}`, {
        headers: { 'X-Api-Key': key },
      });
      if (!res.ok) return fallback;
      const { results = [] } = (await res.json()) as { results?: { name: string; kinguinId: number; platform?: string; regionalLimitations?: string; price?: number; qty?: number }[] };
      const best = new Map<string, { platform: string; region: string; price: string; url: string; raw: number }>();
      for (const p of results) {
        if (!p.platform || !p.price || p.qty === 0) continue;
        const cur = best.get(p.platform);
        if (cur && cur.raw <= p.price) continue;
        best.set(p.platform, { platform: p.platform, region: p.regionalLimitations ?? 'Global', price: `€${p.price.toFixed(2)}`, url: `https://www.kinguin.net/category/${p.kinguinId}/${slugify(p.name)}`, raw: p.price });
      }
      const offers = [...best.values()].map(({ raw: _raw, ...o }) => o);
      return offers.length ? { live: true, searchUrl: search(), offers } : fallback;
    } catch {
      return fallback;
    }
  }
}
