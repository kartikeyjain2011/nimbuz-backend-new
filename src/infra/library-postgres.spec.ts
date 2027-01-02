import { storePage } from '../games/launch-links';
import { readFileSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityLog } from '../activity/activity-log.service';
import { GamesService } from '../games/games.service';
import type { PrismaService } from '../prisma/prisma.service';
import { InventoryService, readReport, type LibraryReport, installStatus } from './inventory.service';
import { titleKey } from '../games/titles';
import { isInside, type LaunchFacts } from './launch.rules';
import { LaunchService } from './launch.service';
import { QueueService } from '../sessions/queue.service';
import { SessionsService } from '../sessions/sessions.service';
import { StoresService } from '../stores/stores.service';

/** A real scan of the library on golden-windows-build (24 Dec 2026). */
const scan = JSON.parse(readFileSync('test/fixtures/library-scan.json', 'utf8')) as LibraryReport;
const later = (r: LibraryReport, minutes: number): LibraryReport => ({ ...r, collectedAt: new Date(Date.parse(r.collectedAt) + minutes * 60_000).toISOString() });
const RIG = 'golden-windows-build';

describe('library reports', () => {
  it('accepts the real scan', () => expect(readReport(scan).games).toHaveLength(94));

  it('refuses a report that is not right as a whole', () => {
    const with_ = (g: object) => ({ ...scan, games: [{ ...scan.games[0], ...g }] });
    for (const bad of [
      null,
      {},
      { ...scan, schemaVersion: 3 },
      { ...scan, volume: { ...scan.volume, id: '' } },
      { ...scan, games: 'all' },
      { ...scan, games: [scan.games[0], scan.games[0]] },
      with_({ launcher: 'cmd' }),
      with_({ path: 'C:\\Windows\\System32' }),
      with_({ path: '..\\..\\Windows' }),
      with_({ productId: '1 & calc' }),
    ])
      expect(() => readReport(bad)).toThrow(/refused/);
  });
});

// Needs an empty, migrated database of its own: every test starts by emptying it.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('game library on PostgreSQL', () => {
  let db: PrismaClient;
  let library: InventoryService;
  let launches: LaunchService;

  beforeAll(() => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    const prisma = db as PrismaService;
    const metrics = { activity: { inc() {} }, events: { inc() {} } } as never;
    const games = new GamesService(prisma, {} as never, { get: () => undefined } as never, {} as never);
    games.describe = async () => 0; // no calls to a store from tests
    library = new InventoryService(prisma, games, { get: () => undefined } as never);
    launches = new LaunchService(prisma, new ActivityLog(prisma, { get: () => undefined } as never, metrics));
  });
  afterAll(() => db?.$disconnect());

  beforeEach(async () => {
    // the event log can't be emptied, which is right; tests only look at their own session's events
    for (const t of ['GameLaunch', 'GameInstall', 'GameVolumeMount', 'InventoryReport', 'GameVolume', 'PlaySession', 'Game']) await db.$executeRawUnsafe(`DELETE FROM "${t}"`);
    await db.region.upsert({ where: { id: 'mumbai' }, create: { id: 'mumbai', name: 'Mumbai', country: 'IN' }, update: {} });
    // what the website already lists, as in prisma/seed.ts
    for (const [slug, title, plan] of [
      ['cyberpunk-2077', 'Cyberpunk 2077', 'pro'],
      ['assassins-creed-shadows', 'Assassins Creed Shadows', 'basic'],
      ['god-of-war-ragnarok', 'God of War Ragnarök', 'pro'],
      ['007-first-light', '007 First Light', 'premium'],
      ['forza-horizon-6', 'Forza Horizon 6', 'basic'],
    ] as const)
      await db.game.create({ data: { slug, title, requiredPlan: plan } });
  });

  const count = (status: 'ready' | 'blocked' | 'incomplete' | 'missing') => db.gameInstall.count({ where: { status } });
  const everything = async () => JSON.stringify(await db.gameInstall.findMany({ orderBy: { id: 'asc' }, omit: { updatedAt: true, lastSeenAt: true } }), (_, v) => (typeof v === 'bigint' ? String(v) : v));

  describe('scans', () => {
    it('stores every installed game with its link, and tells copies, add-ons and leftovers apart', async () => {
      const r = await library.ingest(scan);
      expect(r).toMatchObject({ status: 'applied', received: 94, missing: 0 });
      const all = await db.gameInstall.findMany();
      expect(all).toHaveLength(94);
      expect(all.filter((i) => i.status === 'incomplete').map((i) => i.title).sort()).toEqual(['Fortnite', 'Grand Theft Auto V Enhanced', "Tom Clancy's Rainbow Six Siege - Test Server"]);
      expect(all.filter((i) => ['addon', 'extra'].includes(i.kind)).map((i) => i.title).sort()).toEqual(['Cyberpunk 2077 - REDmod', 'Cyberpunk 2077 Bonus Content', 'Dying Light 2 Stay Human: Bloody Ties', "Marvel's Guardians of the Galaxy: Social-Lord Outfit"]);
      // the EA app doesn't work on that machine: its 7 games, and the 6 that Steam hands to it
      expect(all.filter((i) => i.status === 'blocked' && i.kind === 'game')).toHaveLength(13);
      expect(all.every((i) => i.status !== 'ready' || i.launchLink)).toBe(true);
      const shadow = all.find((i) => i.title.startsWith('Shadow of the Tomb Raider'))!;
      expect(shadow.launchLink).toBe('com.epicgames.launcher://apps/4b5461ca8d1c488787b5200b420de066%3Aa61625d8a2e04a4aaf033312c649616c%3A890d9cf396d04922a1559333df419fed?action=launch&silent=true');
      expect(shadow.path).toBe('EpicGames\\ShadowoftheTombRaider');
    });

    it('puts copies of the same game together and different games apart', async () => {
      await library.ingest(scan);
      const of = async (slug: string) => (await db.gameInstall.findMany({ where: { gameSlug: slug }, orderBy: { launcher: 'asc' } })).map((i) => i.launcher);
      expect(await of('watch-dogs-2')).toEqual(['steam', 'ubisoft']);
      expect(await of('alan-wake')).toEqual(['steam', 'epic']);
      expect(await of('need-for-speed-unbound')).toEqual(['steam', 'ea']);
      expect(await of('assassins-creed-shadows')).toEqual(['ubisoft']);
      expect(await of('god-of-war-ragnarok')).toEqual([]);
      expect(await of('god-of-war')).toEqual(['epic']);
      for (const slug of ['rise-of-the-tomb-raider-20-year-celebration', 'shadow-of-the-tomb-raider-definitive-edition', 'tomb-raider-game-of-the-year-edition']) expect(await of(slug)).toEqual(['epic']);
      expect(await db.gameInstall.count({ where: { kind: { in: ['game', 'demo'] }, gameSlug: null } })).toBe(0);
      const review = await db.gameInstall.findMany({ where: { review: { not: null } }, select: { title: true, review: true, similar: true } });
      expect(review).toEqual([{ title: 'Ori and the Blind Forest: Definitive Edition', review: 'same_family', similar: ['ori-and-the-blind-forest'] }]);
    });

    it('keeps the columns on Game that other code reads, and the plan tiers', async () => {
      await library.ingest(scan);
      expect(await db.game.findUnique({ where: { slug: 'cyberpunk-2077' } })).toMatchObject({ installed: true, launcher: 'epic', launcherId: 'Ginger', installDir: 'F:\\EpicGames\\Cyberpunk2077', requiredPlan: 'pro' });
      // of two copies the one that works
      expect(await db.game.findUnique({ where: { slug: 'watch-dogs-2' } })).toMatchObject({ installed: true, launcher: 'ubisoft', launcherId: '2688', steamAppId: 447040 });
      expect(await db.game.findUnique({ where: { slug: 'forza-horizon-6' } })).toMatchObject({ installed: false });
      expect(await db.game.findUnique({ where: { slug: 'fortnite' } })).toMatchObject({ installed: false });
    });

    it('every startable copy has a link, ids, a folder and a program of its own', async () => {
      await library.ingest(scan);
      const ready = await db.gameInstall.findMany({ where: { status: 'ready' }, include: { game: true } });
      expect(ready).toHaveLength(74);
      for (const list of [ready.map((i) => i.launchLink), ready.map((i) => i.path.toLowerCase())]) expect(new Set(list).size).toBe(ready.length);
      for (const i of ready) {
        expect(titleKey(i.game!.title)).toBe(titleKey(i.title));
        expect(i.launchLink).toContain(i.productId);
        expect(isInside(i.program, i.path)).toBe(true);
        expect(ready.filter((x) => x !== i && isInside(x.path + '\\', i.path))).toEqual([]);
      }
    });

    it('changes nothing the second time', async () => {
      await library.ingest(scan);
      const [installs, games] = [await everything(), await db.game.count()];
      expect(await library.ingest(later(scan, 60))).toMatchObject({ created: 0, missing: 0, status: 'applied' });
      expect(await everything()).toBe(installs);
      expect(await db.game.count()).toBe(games);
    });

    it('takes two scans at the same time one after the other', async () => {
      await Promise.all([library.ingest(scan), library.ingest(later(scan, 1)), library.ingest(later(scan, 2))]);
      expect(await db.gameInstall.count()).toBe(94);
      expect(await db.inventoryReport.count()).toBe(3);
    });

    it('marks a removed game, keeps its row, and brings it back', async () => {
      await library.ingest(scan);
      const without = { ...later(scan, 60), games: scan.games.filter((g) => g.title !== 'HITMAN') };
      expect(await library.ingest(without)).toMatchObject({ missing: 1, status: 'applied' });
      const gone = await db.gameInstall.findFirstOrThrow({ where: { title: 'HITMAN' } });
      expect(gone).toMatchObject({ status: 'missing', gameSlug: 'hitman' });
      expect(await db.game.findUnique({ where: { slug: 'hitman' } })).toMatchObject({ installed: false });
      await library.ingest(later(scan, 120));
      expect(await db.gameInstall.findUnique({ where: { id: gone.id } })).toMatchObject({ status: 'ready', missingSince: null });
      expect(await db.game.findUnique({ where: { slug: 'hitman' } })).toMatchObject({ installed: true });
    });

    it('a scan that could not read a launcher leaves its games alone', async () => {
      await library.ingest(scan);
      const partial = { ...later(scan, 60), stores: ['steam', 'ubisoft', 'ea'], games: scan.games.filter((g) => g.launcher !== 'epic') };
      expect(await library.ingest(partial)).toMatchObject({ missing: 0, status: 'applied' });
      expect(await count('missing')).toBe(0);
      expect((await db.inventoryReport.findFirstOrThrow({ orderBy: { receivedAt: 'desc' } })).failedStores).toEqual(['epic']);
    });

    it("doesn't believe that a library emptied itself until a second scan says so", async () => {
      await library.ingest(scan);
      const empty = { ...later(scan, 60), games: scan.games.filter((g) => g.launcher !== 'steam') };
      expect(await library.ingest(empty)).toMatchObject({ status: 'held', missing: 37 });
      expect(await count('missing')).toBe(0);
      // the same report once more is not a second look
      expect(await library.ingest(empty)).toMatchObject({ status: 'held' });
      expect(await library.ingest(later(empty, 60))).toMatchObject({ status: 'applied', missing: 37 });
      expect(await count('missing')).toBe(37);
    });

    it('ignores a report that is older than the last one', async () => {
      await library.ingest(later(scan, 60));
      expect(await library.ingest({ ...scan, games: scan.games.slice(0, 90) })).toMatchObject({ status: 'outdated' });
      expect(await count('missing')).toBe(0);
    });

    it('keeps what a person decided', async () => {
      await library.ingest(scan);
      const ori = await db.gameInstall.findFirstOrThrow({ where: { review: 'same_family' } });
      await library.assign(ori.id, 'ori-and-the-blind-forest');
      await library.ingest(later(scan, 60));
      expect(await db.gameInstall.findUnique({ where: { id: ori.id } })).toMatchObject({ gameSlug: 'ori-and-the-blind-forest', matchedBy: 'person', review: null });
    });

    it('follows the library to another drive letter', async () => {
      await library.ingest(scan);
      await library.ingest({ ...later(scan, 60), volume: { ...scan.volume, letter: 'D' } });
      expect(await db.gameInstall.count()).toBe(94);
      expect(await db.game.findUnique({ where: { slug: 'hitman' } })).toMatchObject({ installDir: 'D:\\EpicGames\\HITMAN' });
    });

    it('the database itself refuses links and folders that lead elsewhere', async () => {
      await library.ingest(scan);
      const { id } = await db.gameInstall.findFirstOrThrow({ where: { launcher: 'steam', status: 'ready' } });
      for (const data of [{ launchLink: 'steam://run/1' }, { launchLink: 'cmd.exe /c calc' }, { path: 'C:\\Windows' }, { path: 'a\\..\\..\\Windows' }, { status: 'missing' as const }, { needs: ['cmd'] }])
        await expect(db.gameInstall.update({ where: { id }, data })).rejects.toThrow();
    });
  });

  describe('who owns a game', () => {
    const ME = '76561198000000001';
    const asked: string[] = [];
    let steam: { owns: string[] | null; free: string[]; confirms: boolean; down: boolean };
    let stores: StoresService;
    const env: Record<string, string | undefined> = { STREAM_TOKEN_SECRET: 'a secret for tests only', SITE_URL: 'https://play.test' };
    const json = (x: unknown) => new Response(JSON.stringify(x));

    beforeEach(async () => {
      await library.ingest(scan);
      await db.user.deleteMany({ where: { id: { in: ['owner', 'other'] } } });
      for (const id of ['owner', 'other']) await db.user.create({ data: { id } });
      env.STEAM_WEB_API_KEY = 'KEY';
      asked.length = 0;
      steam = { owns: ['1659040'], free: [], confirms: true, down: false };
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        asked.push(url);
        expect(url).not.toContain('KEY'); // it would end up in logs
        if (steam.down) throw new Error('down');
        const u = new URL(url);
        if (u.pathname === '/openid/login') return new Response(`ns:http://specs.openid.net/auth/2.0\nis_valid:${steam.confirms && String(init?.body).includes('check_authentication')}\n`);
        if (u.pathname.includes('GetPlayerSummaries')) return json({ response: { players: [{ personaname: 'Kay' }] } });
        if (u.pathname.includes('GetOwnedGames')) {
          const only = (JSON.parse(u.searchParams.get('input_json')!) as { appids_filter?: number[] }).appids_filter?.map(String);
          const games = steam.owns?.filter((g) => !only || only.includes(g)).map((g) => ({ appid: Number(g) }));
          return json({ response: !games || (only && !games.length) ? {} : { game_count: games.length, games } });
        }
        const id = u.searchParams.get('appids')!;
        return json({ [id]: { success: true, data: { is_free: steam.free.includes(id) } } });
      });
      const log = new ActivityLog(db as PrismaService, { get: () => undefined } as never, { activity: { inc() {} }, events: { inc() {} } } as never);
      stores = new StoresService(db as PrismaService, { get: (k: string) => env[k], getOrThrow: (k: string) => env[k]! } as never, { ensure: async () => {} } as never, log);
    });
    afterEach(() => vi.unstubAllGlobals());

    const steamGame = async (productId = '1659040') => (await db.gameInstall.findFirstOrThrow({ where: { launcher: 'steam', productId, status: 'ready' } })).gameSlug!;
    /** what Steam puts in the address when it sends the player back */
    const back = (user: string, more: Record<string, string> = {}) => {
      const to = new URL(stores.linkUrl(user).url).searchParams.get('openid.return_to')!;
      const id = `https://steamcommunity.com/openid/id/${ME}`;
      return { 'openid.mode': 'id_res', 'openid.op_endpoint': 'https://steamcommunity.com/openid/login', 'openid.claimed_id': id, 'openid.identity': id, 'openid.return_to': to, 'openid.response_nonce': `${new Date().toISOString().slice(0, 19)}Zabc`, 'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle', 'openid.sig': 'x', ...more };
    };

    it('asks to link first, then says yes for a game of theirs and no for another', async () => {
      const slug = await steamGame();
      expect(await stores.check('owner', slug, 'steam')).toMatchObject({ state: 'link', ok: false });
      await expect(stores.require('owner', slug, 'steam')).rejects.toMatchObject({ status: 403, response: { code: 'LINK_STORE' } });
      await stores.finishLink('owner', back('owner'));
      expect(await stores.owned('owner')).toEqual([slug]); // known right after linking, for all of them at once
      expect(await stores.check('owner', slug, 'steam')).toMatchObject({ state: 'owned', ok: true, account: 'Kay' });
      const other = await db.gameInstall.findFirstOrThrow({ where: { launcher: 'steam', status: 'ready', productId: { not: '1659040' } } });
      await expect(stores.require('owner', other.gameSlug!, 'steam')).rejects.toMatchObject({ response: { code: 'NOT_OWNED', storeUrl: `https://store.steampowered.com/app/${other.productId}/` } });
      steam.free = [other.productId];
      expect(await stores.check('owner', other.gameSlug!, 'steam')).toMatchObject({ state: 'free', ok: true });
    });

    it('remembers a yes for a while and never a no', async () => {
      const slug = await steamGame();
      steam.owns = [];
      await stores.finishLink('owner', back('owner'));
      expect((await stores.check('owner', slug, 'steam')).state).toBe('not_owned');
      steam.owns = ['1659040']; // bought just now
      expect((await stores.check('owner', slug, 'steam')).state).toBe('owned');
      const n = asked.length;
      expect((await stores.check('owner', slug, 'steam')).state).toBe('owned');
      expect(asked).toHaveLength(n);
      steam.owns = []; // given back, and asked again on purpose
      expect((await stores.check('owner', slug, 'steam', true)).state).toBe('not_owned');
    });

    it('tells hidden games from missing ones', async () => {
      steam.owns = null;
      await stores.finishLink('owner', back('owner'));
      expect(await stores.check('owner', await steamGame(), 'steam')).toMatchObject({ state: 'private', ok: false });
    });

    it("starts nothing while Steam doesn't answer, and leaves it to Steam's launcher without a key", async () => {
      const slug = await steamGame();
      await stores.finishLink('owner', back('owner'));
      steam.down = true;
      expect(await stores.check('owner', slug, 'steam')).toMatchObject({ state: 'owned' }); // it said so a moment ago
      expect(await stores.check('owner', slug, 'steam', true)).toMatchObject({ state: 'busy', ok: false });
      await db.ownershipCheck.deleteMany({ where: { userId: 'owner' } });
      await expect(stores.require('owner', slug, 'steam')).rejects.toMatchObject({ response: { code: 'STORE_BUSY' } });
      env.STEAM_WEB_API_KEY = '';
      expect(await stores.check('other', slug, 'steam')).toMatchObject({ state: 'store_checks', ok: true });
      expect(() => stores.linkUrl('other')).toThrow(/switched on/);
    });

    it('says where every store sells the game, from our own list', async () => {
      for (const i of await db.gameInstall.findMany({ where: { status: 'ready', gameSlug: { not: null } } })) {
        const { storeUrl } = await stores.check('other', i.gameSlug!, i.launcher);
        const host = { steam: 'store.steampowered.com', epic: 'store.epicgames.com', ubisoft: 'store.ubisoft.com', ea: 'www.ea.com' }[i.launcher];
        expect(new URL(storeUrl!)).toMatchObject({ protocol: 'https:', host });
      }
      expect(storePage('epic', 'x', 'WATCH_DOGS™ & more')).toBe('https://store.epicgames.com/en-US/browse?q=WATCH_DOGS%20%26%20more&sortBy=relevancy&sortDir=DESC');
      expect(storePage('steam', '../../evil', 'Hades')).toBe('https://store.steampowered.com/search/?term=Hades');
      expect(storePage('ea', '16050355', 'It Takes Two')).toBe('https://www.ea.com/games/it-takes-two');
      expect(storePage('ea', '1', 'Unknown')).toBe('https://www.ea.com/games/library');
    });

    it('says honestly that Epic and Ubisoft only check at the sign-in', async () => {
      const epic = await db.gameInstall.findFirstOrThrow({ where: { launcher: 'epic', status: 'ready' } });
      expect(await stores.check('owner', epic.gameSlug!, 'epic')).toMatchObject({ state: 'store_checks', ok: true, launcher: { id: 'epic' } });
    });

    it('believes only an answer that Steam confirms, for the player who asked', async () => {
      const no = async (user: string, said: Record<string, string>) => expect(stores.finishLink(user, said)).rejects.toMatchObject({ status: 400 });
      await no('other', back('owner')); // someone else's link
      await no('owner', back('owner', { 'openid.claimed_id': `https://evil.test/openid/id/${ME}` }));
      await no('owner', back('owner', { 'openid.op_endpoint': 'https://evil.test/openid/login' }));
      await no('owner', back('owner', { 'openid.return_to': 'https://evil.test/dashboard/settings/steam?state=x' }));
      await no('owner', back('owner', { 'openid.signed': 'signed,claimed_id' }));
      await no('owner', back('owner', { 'openid.response_nonce': '2020-01-01T00:00:00Zabc' }));
      await no('owner', back('owner', { 'openid.mode': 'cancel' }));
      steam.confirms = false;
      await no('owner', back('owner'));
      expect(await db.storeAccount.count({ where: { userId: { in: ['owner', 'other'] } } })).toBe(0);
    });

    it('one Steam account belongs to one player, until they unlink it', async () => {
      await stores.finishLink('owner', back('owner'));
      await expect(stores.finishLink('other', back('other'))).rejects.toMatchObject({ status: 409, response: { code: 'STEAM_IN_USE' } });
      expect((await stores.unlink('owner', 'steam'))[0].linked).toBe(false);
      expect((await stores.finishLink('other', back('other')))[0]).toMatchObject({ linked: true, account: 'Kay' });
    });
  });

  describe('launches', () => {
    let session: string;
    const start = async (slug: string, wanted?: string) => {
      await db.user.upsert({ where: { id: 'player' }, create: { id: 'player' }, update: {} });
      return db.$transaction(async (tx) => {
        const install = await launches.pick(tx, slug, RIG, wanted);
        const now = new Date();
        const s = await tx.playSession.create({
          data: { userId: 'player', gameSlug: slug, regionId: 'mumbai', plan: 'performance', status: 'running', vmName: RIG, startedAt: now, bootAt: now, rigReadyAt: now, launcher: install?.launcher, ...(install && { launch: { create: { installId: install.id, rigName: RIG } } }) },
        });
        return s.id;
      });
    };
    const picture = () => db.playSession.update({ where: { id: session }, data: { connectedAt: new Date(), lastSeenAt: new Date() } });
    const end = async () => {
      const { runningAt } = await db.playSession.findUniqueOrThrow({ where: { id: session } });
      await db.playSession.update({ where: { id: session }, data: { status: 'ended', endedAt: new Date(), endReason: 'user', playedUntil: runningAt && new Date() } });
    };
    const says = (id: string, f: Partial<LaunchFacts>) => launches.sync(RIG, { id, attempt: 1, launcherUp: true, signedIn: true, ...f });
    const state = async () => (await launches.view(session))?.state;
    const events = async () => (await db.playEvent.findMany({ where: { sessionId: session }, orderBy: { seq: 'asc' } })).map((e) => e.type);

    beforeEach(async () => {
      await library.ingest(scan);
    });

    describe('between two players', () => {
      const rig = () => db.rig.findUniqueOrThrow({ where: { name: RIG } });
      beforeEach(async () => {
        const row = { regionId: 'mumbai', tier: 'performance', provider: 'fixed', status: 'releasing', note: null } as const;
        await db.rig.upsert({ where: { name: RIG }, create: { name: RIG, ...row }, update: row });
      });
      afterEach(() => db.rig.deleteMany({ where: { name: RIG } }));

      it('keeps the machine until it is signed out everywhere', async () => {
        session = await start('hitman');
        await picture();
        await db.rig.update({ where: { name: RIG }, data: { status: 'in_use' } });
        const id = (await launches.sync(RIG, null)).order!.id;
        await end();
        await db.rig.update({ where: { name: RIG }, data: { status: 'releasing' } });
        // the game first, then the sign-ins
        expect((await launches.sync(RIG, null)).order).toEqual({ do: 'close', id });
        expect((await says(id, { cleaned: true })).order).toEqual({ do: 'clean', id: session });
        expect((await rig()).status).toBe('releasing');
        // news about an older session doesn't open it
        expect((await launches.sync(RIG, null, { id: 'older', clean: true, left: [] })).order).toEqual({ do: 'clean', id: session });
        expect((await rig()).status).toBe('releasing');
        await launches.sync(RIG, null, { id: session, clean: true, left: [] });
        expect((await rig()).status).toBe('free');
        expect((await launches.sync(RIG, null)).order).toBeNull();
      });

      it('stays closed when a sign-in is left, says so once, and tries again', async () => {
        session = await start('hitman');
        await end();
        const left = { id: session, clean: false, left: ['steam: loginusers.vdf'] };
        for (let i = 0; i < 3; i++) await launches.sync(RIG, null, left);
        // "clean" next to a list of what is left isn't believed
        await launches.sync(RIG, null, { ...left, clean: true });
        expect(await rig()).toMatchObject({ status: 'releasing', note: 'not signed out: steam: loginusers.vdf' });
        expect(await db.playEvent.count({ where: { type: 'rig.not_clean', at: { gte: (await rig()).createdAt } } })).toBe(1);
        expect((await launches.sync(RIG, null)).order).toEqual({ do: 'clean', id: session });
      });
    });

    it('asks for the second store, and lets them try again when it was closed', async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await db.gameInstall.updateMany({ where: { launches: { some: { id } } }, data: { needs: ['ea'] } });
      const seen = async () => (await launches.view(session))!;
      await says(id, { owned: true });
      await says(id, { asks: 'account', second: 'ea' });
      expect(await seen()).toMatchObject({ state: 'starting', asks: true, signIn: true, verified: true, started: false });
      expect((await seen()).message).toContain('also needs your EA app account');
      await says(id, { second: 'ea', secondGone: 3 });
      expect((await seen()).state).toBe('starting'); // it may only be updating itself
      await says(id, { second: 'ea', secondGone: 9 });
      expect(await seen()).toMatchObject({ state: 'failed', canRetry: true });
      expect((await seen()).message).toContain('Try again');
      await launches.retry('player', session);
      expect((await launches.sync(RIG, null)).order).toMatchObject({ do: 'open', attempt: 2 });
      await says(id, { attempt: 2, program: 'EpicGames\\HITMAN\\Retail\\HITMAN.exe', aliveSeconds: 1, byLauncher: true });
      expect(await seen()).toMatchObject({ started: true, asks: false, signIn: false });
      await db.gameInstall.updateMany({ where: { launches: { some: { id } } }, data: { needs: [] } });
    });

    it('opens a store that starts games by itself only once somebody is looking', async () => {
      const i = await db.gameInstall.findFirstOrThrow({ where: { launcher: 'ubisoft', status: 'ready', gameSlug: { not: null } } });
      session = await start(i.gameSlug!, 'ubisoft');
      expect((await launches.sync(RIG, null)).order).toBeNull();
      await picture();
      expect((await launches.sync(RIG, null)).order).toMatchObject({ do: 'open', launcher: 'ubisoft' });
    });

    it("doesn't offer a game whose anti-cheat refuses our machines", () => {
      const game = { launcher: 'steam', productId: '1238810', title: 'Battlefield V', path: 'x', program: 'x.exe' } as never as Parameters<typeof installStatus>[0];
      expect(installStatus(game, 'game', { steam: true }).status).toBe('ready');
      expect(installStatus({ ...game, refusesVm: true }, 'game', { steam: true })).toMatchObject({ status: 'blocked', problem: expect.stringContaining('anti-cheat') });
    });

    it('writes down the sign-in, the licence check and the close', async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      const row = () => db.gameLaunch.findFirstOrThrow({ where: { id } });
      await says(id, { signedIn: false });
      expect(await row()).toMatchObject({ state: 'sign_in', signedInAt: null, ownedAt: null });
      await says(id, { signedIn: true });
      expect((await row()).signedInAt).not.toBeNull();
      await says(id, { program: 'EpicGames\\HITMAN\\Retail\\HITMAN.exe', aliveSeconds: 30, byLauncher: true });
      expect(await row()).toMatchObject({ state: 'running', closedAt: null });
      expect((await row()).ownedAt).not.toBeNull();
      await says(id, { ranSeconds: 300, goneSeconds: 1 });
      expect(await state()).toBe('running');
      await says(id, { ranSeconds: 300, goneSeconds: 9 });
      expect(await row()).toMatchObject({ state: 'closed' });
      expect((await row()).closedAt).not.toBeNull();
    });

    describe('paid time', () => {
      const given: string[] = [];
      let sessions: SessionsService;
      const row = () => db.playSession.findUniqueOrThrow({ where: { id: session } });
      const ago = (s: number) => new Date(Date.now() - s * 1000);
      const GAME = { program: 'EpicGames\\HITMAN\\Retail\\HITMAN.exe', aliveSeconds: 30 };
      beforeEach(async () => {
        given.length = 0;
        const prisma = db as PrismaService;
        const log = new ActivityLog(prisma, { get: () => undefined } as never, { activity: { inc() {} }, events: { inc() {} } } as never);
        sessions = new SessionsService(prisma, { changed() {} } as never, { release: async () => RIG } as never, {} as never, {} as never, { usage: async () => ({ remainingSeconds: 3600 }), notify() {} } as never,
          { giveBack: async (_: unknown, id: string) => void given.push(id), used: async () => {} } as never, log, { sessionsEnded: { inc() {} } } as never, launches, {} as never);
        session = await start('hitman');
      });
      const open = async () => {
        await sessions.seen('player', session, true);
        return (await launches.sync(RIG, null)).order!.id;
      };

      it('waits less long for someone who left while signing in than for a player', async () => {
        const id = await open();
        await says(id, { signedIn: false });
        const gone = (seconds: number) => db.playSession.update({ where: { id: session }, data: { lastSeenAt: ago(seconds) } });
        await gone(80);
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'running' }); // e.g. looking at a phone for a code
        await gone(100);
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended', endReason: 'disconnected', runningAt: null });
      });

      it('ends when the player closes the store before the game runs', async () => {
        const id = await open();
        await says(id, { signedIn: false });
        await says(id, { launcherUp: false, signedIn: null, launcherGone: 0 });
        expect((await launches.view(session))!.state).not.toBe('closed'); // it may only be restarting itself
        let told = 0;
        launches.closed = () => void told++;
        await says(id, { launcherUp: false, signedIn: null, launcherGone: 1 });
        launches.closed = () => {};
        expect(told).toBe(1); // nobody has to look for it
        expect(await launches.view(session)).toMatchObject({ state: 'closed', message: 'Epic Games was closed, so this session is ending.' });
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended', endReason: 'store_closed', runningAt: null });
      });

      it('goes on when they close the store or sign out while the game runs, and ends with the game', async () => {
        const id = await open();
        await says(id, { ...GAME, byLauncher: true });
        await sessions.startClocks();
        await says(id, { ...GAME, byLauncher: true, signedIn: false, signedOut: 0 });
        expect((await launches.view(session))!.state).toBe('running');
        await says(id, { ...GAME, byLauncher: true, signedIn: false, signedOut: 4 });
        await says(id, { ...GAME, byLauncher: null, launcherUp: false, signedIn: null, launcherGone: 60 });
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'running' });
        await says(id, { launcherUp: false, signedIn: null, launcherGone: 900, ranSeconds: 840, goneSeconds: 10 });
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended' });
      });

      it('waits for a player whose connection is lost', async () => {
        const gone = (seconds: number) => db.playSession.update({ where: { id: session }, data: { lastSeenAt: ago(seconds) } });
        await says(await open(), { ...GAME, byLauncher: true });
        await sessions.startClocks();
        await gone(100);
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'running' }); // a game is waited for
        await gone(200);
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended', endReason: 'disconnected' });
      });

      it('starts with the game, not with the picture', async () => {
        await db.gameLaunch.updateMany({ where: { sessionId: session }, data: { requestedAt: ago(61) } });
        expect((await launches.sync(RIG, null)).order).toBeNull(); // their page never came
        const id = await open();
        await says(id, { signedIn: false });
        await sessions.startClocks();
        expect(await row()).toMatchObject({ status: 'running', runningAt: null, endsAt: null });
        expect((await launches.view(session))?.free).toBe(true);
        await says(id, { ...GAME, aliveSeconds: 2, byLauncher: true });
        await sessions.startClocks();
        expect((await row()).runningAt).toBeNull(); // it may still be the store's own check
        await says(id, { ...GAME, byLauncher: true });
        await sessions.startClocks();
        const s = await row();
        expect(s.runningAt!.getTime()).toBeGreaterThanOrEqual(s.connectedAt!.getTime());
        expect(s.endsAt!.getTime() - s.runningAt!.getTime()).toBe(3600_000);
        await sessions.startClocks(); // once
        expect((await row()).runningAt).toEqual(s.runningAt);
        expect((await launches.view(session))?.free).toBe(false);
        expect((await events()).filter((e) => e === 'session.connected' || e === 'session.playing')).toEqual(['session.connected', 'session.playing']);
      });

      it('never starts for a game the store did not start', async () => {
        const id = await open();
        await says(id, { ...GAME, byLauncher: false });
        await says(id, { ...GAME, byLauncher: null, signedIn: false });
        await sessions.startClocks();
        expect((await row()).runningAt).toBeNull();
      });

      it('starts when the store started it through a program that is gone again', async () => {
        await says(await open(), { ...GAME, byLauncher: null });
        await sessions.startClocks();
        expect((await row()).runningAt).not.toBeNull();
      });

      it('costs nothing when the store never starts it', async () => {
        const id = await open();
        await db.gameLaunch.update({ where: { id }, data: { state: 'failed', reason: 'did_not_start', reportedAt: ago(60) } });
        await sessions.endDue();
        expect((await row()).status).toBe('running'); // time to press "try again"
        await db.gameLaunch.update({ where: { id }, data: { reportedAt: ago(95) } });
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended', endReason: 'not_verified', runningAt: null, playedUntil: null });
      });

      describe("the store's own verdict", () => {
        let stores: StoresService;
        beforeEach(async () => {
          await db.ownershipCheck.deleteMany({ where: { userId: 'player' } });
          await db.storeVisit.deleteMany({ where: { userId: 'player' } });
          const log = new ActivityLog(db as PrismaService, { get: () => undefined } as never, { activity: { inc() {} }, events: { inc() {} } } as never);
          stores = new StoresService(db as PrismaService, { get: () => undefined } as never, {} as never, log);
        });
        const ask = (slug = 'hitman', launcher = 'epic', again = false) => stores.check('player', slug, launcher, again);

        it('a no ends it at once, costs nothing and is not kept', async () => {
          const id = await open();
          await says(id, { owned: false });
          expect(await launches.view(session)).toMatchObject({ state: 'failed', canRetry: false, message: expect.stringMatching(/doesn't own/) });
          await sessions.startClocks();
          await sessions.endDue();
          expect(await row()).toMatchObject({ status: 'ended', endReason: 'not_owned', runningAt: null });
          expect((await ask()).state).toBe('store_checks');
        });

        it('a yes is known the next time, before a machine is started, for thirty days', async () => {
          expect((await ask()).state).toBe('store_checks');
          const id = await open();
          expect((await launches.view(session))?.verified).toBe(false);
          await says(id, { owned: true });
          expect(await launches.view(session)).toMatchObject({ verified: true, free: true, state: 'starting', message: expect.stringMatching(/confirms that you own/) });
          expect(await ask()).toMatchObject({ state: 'owned', ok: true, message: expect.stringMatching(/^Epic Games confirmed on/) });
          await sessions.startClocks();
          expect((await row()).runningAt).toBeNull(); // owning it is not playing it
          await db.ownershipCheck.updateMany({ where: { userId: 'player' }, data: { checkedAt: ago(31 * 86400) } });
          expect((await ask()).state).toBe('store_checks');
        });

        it('a later no takes an earlier yes back', async () => {
          const id = await open();
          await says(id, { owned: true });
          await says(id, { owned: false });
          expect((await ask()).state).toBe('store_checks');
        });

        it('links the whole store with one sign-in, and unlinks it again', async () => {
          const some = await db.gameInstall.findMany({ where: { launcher: 'epic', status: 'ready' }, take: 4, orderBy: { productId: 'asc' } });
          const id = await open();
          await says(id, { owned: true, owns: some.map((i) => i.productId) });
          await says(id, { owned: true, owns: ['not one of ours'] }); // once per session
          const mine = await db.gameInstall.findFirstOrThrow({ where: { launcher: 'epic', gameSlug: 'hitman' } });
          const slugs = [...new Set([...some.map((i) => i.gameSlug!), mine.gameSlug!])].sort();
          expect((await stores.owned('player')).sort()).toEqual(slugs);
          const epic = async () => (await stores.mine('player')).find((x) => x.id === 'epic')!;
          expect(await epic()).toMatchObject({ linked: true, owned: slugs.length, of: 32, canLink: false });
          expect((await stores.mine('player')).find((x) => x.id === 'ubisoft')).toMatchObject({ linked: false, owned: 0, of: 12 });
          // the ones it didn't name aren't called "not owned": the list may have been cut short
          const other = await db.gameInstall.findFirstOrThrow({ where: { launcher: 'epic', status: 'ready', productId: { notIn: [...some.map((i) => i.productId), mine.productId] } } });
          expect((await ask(other.gameSlug!)).state).toBe('store_checks');
          await stores.unlink('player', 'epic');
          expect(await stores.owned('player')).toEqual([]);
          expect((await epic()).linked).toBe(false);
        });

        it('a full list settles every game of that store at once', async () => {
          await end();
          const [mine, other] = await db.gameInstall.findMany({ where: { launcher: 'ubisoft', status: 'ready' }, orderBy: { productId: 'asc' }, take: 2 });
          session = await start(mine.gameSlug!, 'ubisoft');
          await launches.sync(RIG, null); // closes the first one
          await db.gameLaunch.updateMany({ where: { sessionId: { not: session } }, data: { cleanedAt: new Date() } });
          const id = await open();
          await says(id, { signedIn: null, owned: true, library: [mine.productId] });
          expect((await ask(mine.gameSlug!, 'ubisoft')).state).toBe('owned');
          expect(await ask(other.gameSlug!, 'ubisoft')).toMatchObject({ state: 'not_owned', ok: false });
          await expect(stores.require('player', other.gameSlug!, 'ubisoft')).rejects.toMatchObject({ status: 403, response: { code: 'NOT_OWNED' } });
          expect((await ask(other.gameSlug!, 'ubisoft', true)).state).toBe('store_checks'); // bought since: asked again
          await expect(stores.require('player', other.gameSlug!, 'ubisoft')).resolves.toMatchObject({ ok: true });
          expect((await ask(mine.gameSlug!, 'ubisoft')).state).toBe('owned');
        });
      });

      it('does not hold a machine for free without end', async () => {
        await open();
        await db.playSession.update({ where: { id: session }, data: { startedAt: ago(700), bootAt: ago(700), rigReadyAt: ago(700), connectedAt: ago(605) } });
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended', endReason: 'not_verified' });
      });

      it('ends at once when the lock is broken, and writes down why', async () => {
        const id = await open();
        await says(id, { ...GAME, byLauncher: true });
        await sessions.startClocks();
        await sessions.endDue();
        expect((await row()).status).toBe('running');
        await says(id, { ...GAME, byLauncher: true, broken: ['shell', 'powershell.exe'] });
        await says(id, { ...GAME, byLauncher: true, broken: ['shell'] });
        await sessions.endDue();
        expect(await row()).toMatchObject({ status: 'ended', endReason: 'seat_broken', failReason: 'the lock was broken: shell, powershell.exe' });
        expect((await events()).filter((e) => e === 'seat.broken')).toHaveLength(1);
      });

      it('ends when a machine says nothing any more while a game runs', async () => {
        const id = await open();
        await says(id, { ...GAME, byLauncher: true });
        await sessions.startClocks();
        await db.gameLaunch.update({ where: { id }, data: { reportedAt: ago(100) } });
        await sessions.endDue();
        expect((await row()).status).toBe('running');
        await db.gameLaunch.update({ where: { id }, data: { reportedAt: ago(125) } });
        await sessions.endDue();
        expect((await row()).endReason).toBe('seat_silent');
      });

      it('without a game to open, time counts from the picture as before', async () => {
        await db.gameLaunch.deleteMany({ where: { sessionId: session } });
        await sessions.seen('player', session, true);
        const s = await row();
        expect(s.runningAt!.getTime() - s.connectedAt!.getTime()).toBeLessThan(2000);
      });

      it('allows twenty unpaid minutes an hour; short visits, our own failures and a yes are not counted', async () => {
        const queue = Object.assign(Object.create(QueueService.prototype) as QueueService, { prisma: db });
        const tries = () => (queue as unknown as { refuseEndlessTries(id: string): Promise<void> }).refuseEndlessTries('player');
        const over = async (since: number, seconds: number, reason: string | null, yes = false) => {
          await db.gameLaunch.updateMany({ where: { sessionId: session }, data: { state: reason ? 'failed' : 'sign_in', reason, openedAt: new Date(Date.now() + 1000), verifiedAt: yes ? new Date() : null } });
          await db.playSession.update({ where: { id: session }, data: { startedAt: ago(since), bootAt: ago(since), rigReadyAt: ago(since), connectedAt: ago(since), status: 'ended', endReason: 'user', endedAt: ago(since - seconds) } });
        };
        const fine = [[4500, 800, 'no_sign_in'], [3000, 290, 'no_sign_in'], [2600, 12, null], [2580, 12, null], [2560, 13, null], [2400, 900, 'not_locked'], [1450, 600, 'did_not_start']] as const;
        for (const [since, seconds, reason] of fine) {
          await over(since, seconds, reason);
          await expect(tries()).resolves.toBeUndefined();
          session = await start('hitman');
        }
        await over(800, 300, 'did_not_start', true);
        await expect(tries()).resolves.toBeUndefined();
        session = await start('hitman');
        await over(400, 300, 'no_sign_in');
        // it goes on once the oldest of them is an hour old
        await expect(tries()).rejects.toMatchObject({ status: 429, response: { code: 'TOO_MANY_TRIES', message: expect.stringMatching(/waited 20 minutes .* again in 10 minutes/) } });
      });
    });

    it('never counts a game that was opened past its launcher', async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await says(id, { program: 'EpicGames\\HITMAN\\Retail\\HITMAN.exe', aliveSeconds: 30, byLauncher: false });
      expect(await db.gameLaunch.findFirstOrThrow({ where: { id } })).toMatchObject({ state: 'starting', runningAt: null, ownedAt: null });
    });

    it('tells the player which other game was stopped, and keeps theirs running', async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      const mine = { program: 'EpicGames\\HITMAN\\Retail\\HITMAN.exe', aliveSeconds: 30, byLauncher: true };
      await says(id, mine);
      await says(id, { ...mine, blocked: ['EpicGames\\GTAV\\PlayGTAV.exe'] });
      expect(await launches.view(session)).toMatchObject({ state: 'running', blocked: 1, blockedTitle: 'Grand Theft Auto V' });
      expect(await db.playEvent.findFirstOrThrow({ where: { sessionId: session, type: 'launch.blocked' } })).toMatchObject({ reason: 'other_game', data: { title: 'Grand Theft Auto V' } });
    });

    it("opens nothing where someone else's sign-in is left", async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await says(id, { error: 'not_clean' });
      expect(await launches.view(session)).toMatchObject({ state: 'failed', canRetry: false, message: expect.stringMatching(/someone else's sign-in/) });
    });

    it('opens the chosen game once, and keeps what was asked for and what ran', async () => {
      session = await start('shadow-of-the-tomb-raider-definitive-edition', 'Epic');
      // the sign-in may open while the picture is still connecting, but not for a page that doesn't come
      await db.gameLaunch.updateMany({ where: { sessionId: session }, data: { requestedAt: new Date(Date.now() - 61_000) } });
      expect(await launches.sync(RIG, null)).toEqual({ order: null, watch: null });
      expect(await state()).toBe('queued');
      await db.gameLaunch.updateMany({ where: { sessionId: session }, data: { requestedAt: new Date() } });

      // two processes ask at the same moment
      const answers = await Promise.all([launches.sync(RIG, null), launches.sync(RIG, null), launches.sync(RIG, null)]);
      const orders = answers.flatMap((a) => a.order ?? []);
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ do: 'open', attempt: 1, launcher: 'epic', volume: 'NIMBUSGAME', path: 'EpicGames\\ShadowoftheTombRaider' });
      expect(JSON.stringify(orders[0])).not.toMatch(/F:|\.exe/);

      const id = orders[0].id;
      await says(id, { launcherUp: false });
      expect(await state()).toBe('opening');
      await says(id, { program: 'EpicGames\\ShadowoftheTombRaider\\SOTTR.exe', aliveSeconds: 2 });
      expect(await state()).toBe('starting');
      await says(id, { program: 'EpicGames\\ShadowoftheTombRaider\\SOTTR.exe', aliveSeconds: 12 });
      expect(await state()).toBe('running');
      const launch = await db.gameLaunch.findFirstOrThrow({ include: { install: true } });
      expect(launch.program).toBe('EpicGames\\ShadowoftheTombRaider\\SOTTR.exe');
      expect(launch.install.lastLaunchedAt).not.toBeNull();
      expect(await events()).toEqual(['launch.opened', 'launch.running']);

      await end();
      expect((await launches.sync(RIG, null)).order).toEqual({ do: 'close', id });
      expect((await says(id, { cleaned: true })).order).toBeNull();
      expect((await launches.sync(RIG, null)).order).toBeNull();
    });

    it("leaves a game closed when the player's page is gone", async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await db.$executeRaw`UPDATE "PlaySession" SET "lastSeenAt" = clock_timestamp() - interval '16 seconds' WHERE "id" = ${session}`;
      await says(id, { ranSeconds: 15, goneSeconds: 25 });
      expect(await launches.view(session)).toMatchObject({ state: 'closed', canRetry: false });
      expect((await launches.sync(RIG, null)).order).toBeNull();
    });

    it('opens it one more time when it closed at once, then says that it failed', async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await says(id, { ranSeconds: 15, goneSeconds: 25 });
      expect((await launches.sync(RIG, null)).order).toMatchObject({ do: 'open', id, attempt: 2 });
      // late news about the first attempt doesn't count
      await says(id, { attempt: 1, ranSeconds: 15, goneSeconds: 40 });
      expect(await state()).toBe('opening');
      await says(id, { attempt: 2, ranSeconds: 9, goneSeconds: 25 });
      expect(await launches.view(session)).toMatchObject({ state: 'failed', canRetry: true });

      // "Try again", pressed twice
      await Promise.all([launches.retry('player', session), launches.retry('player', session)]);
      const again = await Promise.all([launches.sync(RIG, null), launches.sync(RIG, null)]);
      expect(again.flatMap((a) => a.order ?? [])).toEqual([expect.objectContaining({ id, attempt: 3 })]);
      await expect(launches.retry('someone-else', session)).rejects.toThrow('not found');
    });

    it('tells the player when another game runs, records it, and only trusts programs from the right folder', async () => {
      session = await start('rise-of-the-tomb-raider-20-year-celebration');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      // a machine that claims another Tomb Raider is the one that was asked for
      await says(id, { program: 'EpicGames\\ShadowoftheTombRaider\\SOTTR.exe', aliveSeconds: 60 });
      expect(await launches.view(session)).toMatchObject({ state: 'failed', message: expect.stringMatching(/^Shadow of the Tomb Raider: Definitive Edition is running on this machine, not Rise of the Tomb Raider/), canRetry: true });
      expect(await db.gameLaunch.findFirstOrThrow()).toMatchObject({ program: null, runningAt: null, otherProgram: 'EpicGames\\ShadowoftheTombRaider\\SOTTR.exe', otherTitle: 'Shadow of the Tomb Raider: Definitive Edition' });
      const failed = await db.playEvent.findFirstOrThrow({ where: { sessionId: session, type: 'launch.failed' } });
      expect(failed).toMatchObject({ reason: 'other_game', gameSlug: 'rise-of-the-tomb-raider-20-year-celebration', data: { ranInsteadTitle: 'Shadow of the Tomb Raider: Definitive Edition' } });
      // the right one after all
      await says(id, { program: 'EpicGames\\RiseoftheTombRaider\\ROTTR.exe', aliveSeconds: 20 });
      expect(await state()).toBe('running');
    });

    it('ignores programs that belong to no game', async () => {
      session = await start('hitman');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await says(id, { other: 'VC\\tool.exe' });
      expect(await state()).toBe('starting');
    });

    it('waits for the player to sign in and counts that time apart', async () => {
      session = await start('nier-automata');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      await says(id, { signedIn: false });
      expect(await launches.view(session)).toMatchObject({ state: 'sign_in', launcher: { id: 'steam', name: 'Steam' } });
      await db.$executeRaw`UPDATE "GameLaunch" SET "signInSince" = now() - interval '4 minutes', "openedAt" = "requestedAt"`;
      await says(id, {});
      const l = await db.gameLaunch.findFirstOrThrow();
      expect(l.state).toBe('starting');
      expect(l.signInSeconds).toBeGreaterThanOrEqual(239);
      expect(l.signInSince).toBeNull();
    });

    it('counts the sign-in from when it began, however often the PC is asked', async () => {
      session = await start('nier-automata');
      await picture();
      const id = (await launches.sync(RIG, null)).order!.id;
      const row = () => db.gameLaunch.findFirstOrThrow({ where: { id } });
      // a look every 0.7 s was rounded up to a whole second each time: five minutes were over after four
      for (let i = 0; i < 12; i++) await says(id, { signedIn: false });
      expect(await row()).toMatchObject({ state: 'sign_in', signInSeconds: 0 });
      const began = (await row()).signInSince!;
      await says(id, { signedIn: false });
      expect((await row()).signInSince).toEqual(began);
      await db.$executeRaw`UPDATE "GameLaunch" SET "requestedAt" = now() - interval '310 seconds', "signInSince" = now() - interval '297 seconds', "openedAt" = now() - interval '300 seconds'`;
      await says(id, { signedIn: false });
      expect((await row()).state).toBe('sign_in');
      await db.$executeRaw`UPDATE "GameLaunch" SET "signInSince" = now() - interval '301 seconds'`;
      await says(id, { signedIn: false });
      expect(await row()).toMatchObject({ state: 'failed', reason: 'no_sign_in' });
    });

    describe('loading the sign-in again', () => {
      const canReload = async () => (await launches.view(session))!.canReload;
      const ask = () => launches.reloadStore('player', session);
      const refused = async (code: string) => expect(ask()).rejects.toMatchObject({ status: 409, response: { code } });
      const later = (s: number) => db.$executeRaw`UPDATE "GameLaunch" SET "reloadAskedAt" = "reloadAskedAt" - ${s}::int * interval '1 second'`;
      let id: string;
      beforeEach(async () => {
        session = await start('hitman');
        await picture();
        id = (await launches.sync(RIG, null)).order!.id;
      });

      it('goes to the PC once, in the same session and the same five minutes', async () => {
        await refused('NOT_NOW'); // no sign-in open yet
        expect((await says(id, { signedIn: false, reloads: 0 })).order).toBeNull();
        expect(await canReload()).toBe(true);
        await db.$executeRaw`UPDATE "GameLaunch" SET "requestedAt" = now() - interval '110 seconds', "signInSince" = now() - interval '100 seconds', "openedAt" = now() - interval '104 seconds'`;
        expect(await ask()).toMatchObject({ state: 'sign_in', canReload: false });
        await refused('TOO_SOON');
        // handed out at the PC's next word, whether it has news or not, until it says that it's done
        expect((await launches.sync(RIG, null)).order).toEqual({ do: 'reload', id, attempt: 1, n: 1 });
        expect((await says(id, { signedIn: false, reloads: 0 })).order).toEqual({ do: 'reload', id, attempt: 1, n: 1 });
        // on its way: the store isn't there for a moment. That is no "closed", and its time goes on
        await says(id, { launcherUp: false, signedIn: null, reloads: 1 });
        expect(await state()).toBe('opening');
        expect((await db.gameLaunch.findFirstOrThrow({ where: { id } })).signInSince).not.toBeNull();
        expect((await says(id, { signedIn: false, reloads: 1 })).order).toBeNull();
        const l = await db.gameLaunch.findFirstOrThrow({ where: { id } });
        expect(l).toMatchObject({ state: 'sign_in', signInSeconds: 0, reloadsAsked: 1, reloadsDone: 1, closedAt: null });
        expect(Date.now() - l.signInSince!.getTime()).toBeGreaterThanOrEqual(100_000);
        expect(await canReload()).toBe(false); // 15 seconds aren't over
        await later(15);
        expect(await canReload()).toBe(true);
        await ask();
        expect((await launches.sync(RIG, null)).order).toMatchObject({ do: 'reload', n: 2 });
        expect(await events()).toEqual(['launch.opened', 'launch.sign_in', 'launch.reloaded', 'launch.sign_in', 'launch.reloaded']);
      });

      it('is for the player of the session alone, and never once somebody is signed in or the game runs', async () => {
        await says(id, { signedIn: false, reloads: 0 });
        await expect(launches.reloadStore('somebody else', session)).rejects.toMatchObject({ status: 404 });
        await expect(launches.reloadStore('player', 'no such session')).rejects.toMatchObject({ status: 404 });
        await ask();
        // they signed in at that very moment: the order is dropped, also for a manager that has just started and has nothing to say yet
        expect((await says(id, { signedIn: true, reloads: 0 })).order).toBeNull();
        expect((await launches.sync(RIG, null)).order).toBeNull();
        expect(await canReload()).toBe(false);
        await later(60);
        await refused('NOT_NOW');
        await says(id, { program: 'EpicGames\\HITMAN\\Retail\\HITMAN.exe', aliveSeconds: 30, byLauncher: true, reloads: 0 });
        await refused('NOT_NOW');
      });

      it('is not offered on a PC that does not know the order: an older one would take it for "close"', async () => {
        await says(id, { signedIn: false });
        expect(await canReload()).toBe(false);
        await refused('NOT_NOW');
      });

      it('two clicks at once load it once', async () => {
        await says(id, { signedIn: false, reloads: 0 });
        const both = await Promise.allSettled([ask(), ask()]);
        expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect((await db.gameLaunch.findFirstOrThrow({ where: { id } })).reloadsAsked).toBe(1);
      });
    });

    it('tells the machine again when it never answered', async () => {
      session = await start('hitman');
      await picture();
      const { order } = await launches.sync(RIG, null);
      expect((await launches.sync(RIG, null)).order).toBeNull();
      await db.$executeRaw`UPDATE "GameLaunch" SET "reportedAt" = now() - interval '31 seconds'`;
      expect((await launches.sync(RIG, null)).order).toEqual(order);
    });

    it('cleans up the last player before opening the next game', async () => {
      session = await start('hitman');
      await picture();
      const first = (await launches.sync(RIG, null)).order!.id;
      await end();
      session = await start('alan-wake', 'steam');
      await picture();
      expect((await launches.sync(RIG, null)).order).toEqual({ do: 'close', id: first });
      expect((await says(first, { cleaned: true })).order).toMatchObject({ do: 'open', launcher: 'steam', productId: '108710' });
    });

    it('a session that never opened anything needs no cleaning', async () => {
      session = await start('hitman');
      await end();
      expect(await launches.sync(RIG, null)).toEqual({ order: null, watch: null });
      expect((await db.gameLaunch.findFirstOrThrow()).cleanedAt).not.toBeNull();
    });

    it('uses the launcher the player picked, but only one that works', async () => {
      const pick = (slug: string, wanted?: string) => launches.pick(db, slug, RIG, wanted);
      expect(await pick('alan-wake', 'Epic')).toMatchObject({ launcher: 'Epic Games' });
      expect(await pick('alan-wake', 'steam')).toMatchObject({ launcher: 'Steam' });
      expect(await pick('watch-dogs-2', 'GOG')).toMatchObject({ launcher: 'Ubisoft Connect' });
      await expect(pick('it-takes-two', 'ea')).rejects.toThrow("can't be started");
      await expect(pick('forza-horizon-6')).rejects.toThrow("can't be started");
    });

    it('without any library known, sessions work as before', async () => {
      for (const t of ['GameInstall', 'GameVolumeMount', 'InventoryReport', 'GameVolume']) await db.$executeRawUnsafe(`DELETE FROM "${t}"`);
      expect(await launches.pick(db, 'forza-horizon-6', RIG)).toBeNull();
    });
  });
});
