import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GameLauncher } from '@prisma/client';
import { ActivityLog } from '../activity/activity-log.service';
import { launcherFrom, LAUNCHERS, storePage } from '../games/launch-links';
import { PrismaService } from '../prisma/prisma.service';
import { ms, pgCode } from '../prisma/sql';
import { UsersService } from '../users/users.service';

const OPENID = 'https://steamcommunity.com/openid/login';
const NS = 'http://specs.openid.net/auth/2.0';
const SELECT = `${NS}/identifier_select`;
const STEAM_ID = /^https:\/\/steamcommunity\.com\/openid\/id\/(7656119\d{10})$/;
/** A "yes" from the store counts this long, so that waiting in line doesn't ask again and again. A "no" is never kept. */
const FRESH_MS = 15 * 60_000;
const STORE: Record<GameLauncher, string> = { steam: 'Steam', epic: 'Epic', ubisoft: 'Ubisoft', ea: 'EA' };
const LINK_MS = 10 * 60_000;
/** What a store's launcher said about an account counts this long on the website. The launcher checks again in every session. */
const VERDICT_MS = 30 * 24 * 60 * 60_000;
const day = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' });

export type OwnershipState =
  /** the store says that this player owns it */
  | 'owned'
  /** free to play: there is nothing to own */
  | 'free'
  | 'not_owned'
  /** no store account is linked yet */
  | 'link'
  /** linked, but the store hides its games from us */
  | 'private'
  /** the store isn't answering: nothing is started until it does */
  | 'busy'
  /** this store doesn't tell anyone: its launcher checks at the sign-in, before any time is counted */
  | 'store_checks';

export type Ownership = {
  state: OwnershipState;
  /** may a machine be started? */
  ok: boolean;
  launcher: { id: GameLauncher; name: string } | null;
  message: string;
  /** where the game is sold */
  storeUrl: string | null;
  account: string | null;
};

type Install = { launcher: GameLauncher; productId: string; title: string };

/**
 * Does the player own the game? Asked before a place in line or a machine is given away.
 *
 * Steam answers that question for an account whose games are visible, once the player has proved that it is theirs
 * (Steam's own sign-in page; we never see a password). Epic, Ubisoft and EA answer nobody but a game's publisher. Their launcher
 * on the machine is asked instead: it says whether the account that signed in owns the game, before any time is counted, and
 * LaunchService.remember keeps the answer for the next time.
 */
@Injectable()
export class StoresService {
  private readonly log = new Logger(StoresService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly users: UsersService,
    private readonly events: ActivityLog,
  ) {}

  /** From https://steamcommunity.com/dev/apikey. Without it Steam games are checked at the sign-in, like the others. */
  private get key() {
    return this.config.get<string>('STEAM_WEB_API_KEY')?.trim() || null;
  }
  private get site() {
    return (this.config.get<string>('SITE_URL') ?? 'http://localhost:3000').split(',')[0].trim().replace(/\/$/, '');
  }

  /* ---------- the player's store accounts ---------- */

  async mine(userId: string) {
    const [account, counts, visits] = await Promise.all([
      this.prisma.storeAccount.findUnique({ where: { userId_launcher: { userId, launcher: 'steam' } } }),
      this.prisma.$queryRaw<{ launcher: GameLauncher; of: number; owned: number; last: Date | null }[]>`
        SELECT i."launcher"::text AS launcher, count(DISTINCT i."gameSlug")::int AS of, count(DISTINCT i."gameSlug") FILTER (WHERE c."productId" IS NOT NULL)::int AS owned, max(c."checkedAt") AS last
        FROM "GameInstall" i LEFT JOIN "OwnershipCheck" c ON c."userId" = ${userId} AND c."launcher" = i."launcher" AND c."productId" = i."productId" AND c."checkedAt" > clock_timestamp() - ${ms(VERDICT_MS)}
        WHERE i."status" = 'ready' AND i."gameSlug" IS NOT NULL GROUP BY 1`,
      this.prisma.storeVisit.findMany({ where: { userId, at: { gt: new Date(Date.now() - VERDICT_MS) } } }),
    ]);
    return (['steam', 'epic', 'ubisoft', 'ea'] as const).map((id) => {
      const n = counts.find((c) => c.launcher === id);
      const web = id === 'steam' ? account : null;
      const at = web?.linkedAt ?? visits.find((v) => v.launcher === id)?.at ?? n?.last ?? null;
      return {
        id,
        name: LAUNCHERS[id].name,
        /** can be linked on the store's own web page, without a machine */
        canLink: id === 'steam' && !!this.key,
        linked: !!at,
        account: web ? (web.name ?? `…${web.externalId.slice(-4)}`) : null,
        linkedAt: at,
        owned: n?.owned ?? 0,
        of: n?.of ?? 0,
      };
    });
  }

  /** Our games this player is known to own, for the marks on the website. */
  async owned(userId: string) {
    const rows = await this.prisma.$queryRaw<{ slug: string }[]>`
      SELECT DISTINCT i."gameSlug" AS slug FROM "OwnershipCheck" c JOIN "GameInstall" i ON i."launcher" = c."launcher" AND i."productId" = c."productId"
      WHERE c."userId" = ${userId} AND c."how" <> 'free' AND c."checkedAt" > clock_timestamp() - ${ms(VERDICT_MS)} AND i."gameSlug" IS NOT NULL`;
    return rows.map((r) => r.slug);
  }

  /** Where to send the player: Steam's own page. It sends them back with a signed answer. */
  linkUrl(userId: string) {
    if (!this.key) throw new ServiceUnavailableException({ code: 'NOT_SET_UP', message: "Linking Steam isn't switched on yet." });
    const back = `${this.site}/dashboard/settings/steam?state=${this.pass(userId)}`;
    const q = new URLSearchParams({ 'openid.ns': NS, 'openid.mode': 'checkid_setup', 'openid.return_to': back, 'openid.realm': this.site, 'openid.identity': SELECT, 'openid.claimed_id': SELECT });
    return { url: `${OPENID}?${q}` };
  }

  /** The player is back from Steam. What the browser brings is worth nothing until Steam itself confirms it. */
  async finishLink(userId: string, said: Record<string, string>) {
    const bad = (why: string) => {
      this.log.warn(`Steam link refused for ${userId}: ${why}`);
      return new BadRequestException({ code: 'LINK_FAILED', message: "Steam didn't confirm this sign-in. Please try again." });
    };
    const get = (k: string) => said[`openid.${k}`] ?? '';
    const steamId = STEAM_ID.exec(get('claimed_id'))?.[1];
    if (get('mode') !== 'id_res' || !steamId) throw bad('no answer');
    if (get('op_endpoint') !== OPENID || get('identity') !== get('claimed_id')) throw bad('not from Steam');
    let back: URL;
    try {
      back = new URL(get('return_to'));
    } catch {
      throw bad('no way back');
    }
    if (back.origin !== new URL(this.site).origin || back.pathname !== '/dashboard/settings/steam') throw bad('meant for another site');
    if (!this.passOk(back.searchParams.get('state'), userId)) throw bad('started by someone else, or too long ago');
    const signed = get('signed').split(',');
    if (!['claimed_id', 'identity', 'return_to', 'response_nonce', 'op_endpoint'].every((f) => signed.includes(f))) throw bad('not everything is signed');
    const at = Date.parse(get('response_nonce').slice(0, 20));
    if (!Number.isFinite(at) || Math.abs(Date.now() - at) > LINK_MS) throw bad('too old');

    const body = new URLSearchParams(Object.entries(said).filter(([k]) => k.startsWith('openid.')));
    body.set('openid.mode', 'check_authentication');
    const answer = await this.ask(OPENID, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
      .then((r) => r.text())
      .catch(() => null);
    if (answer === null) throw new ServiceUnavailableException({ code: 'STORE_BUSY', message: "Steam isn't answering. Please try again in a moment." });
    if (!/^is_valid\s*:\s*true\s*$/m.test(answer)) throw bad('Steam says no');

    const name = await this.steamName(steamId);
    await this.users.ensure(userId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.storeAccount.upsert({ where: { userId_launcher: { userId, launcher: 'steam' } }, create: { userId, launcher: 'steam', externalId: steamId, name }, update: { externalId: steamId, name, linkedAt: new Date() } });
        await tx.ownershipCheck.deleteMany({ where: { userId, launcher: 'steam' } }); // another account, other games
        await this.events.add(tx, [{ type: 'store.linked', userId, data: { store: 'steam' } }]);
      });
    } catch (e) {
      if (pgCode(e) !== '23505' && (e as { code?: string }).code !== 'P2002') throw e;
      throw new ConflictException({ code: 'STEAM_IN_USE', message: 'This Steam account is already linked to another Nimbuz account.' });
    }
    // linking worked either way; hidden games are explained when one is picked
    await this.syncSteam(userId, steamId).catch((e: Error) => this.log.warn(`Steam games of ${userId}: ${e.message}`));
    return this.mine(userId);
  }

  async unlink(userId: string, launcher: GameLauncher) {
    await this.prisma.$transaction(async (tx) => {
      const gone = await Promise.all([tx.storeAccount.deleteMany({ where: { userId, launcher } }), tx.ownershipCheck.deleteMany({ where: { userId, launcher } }), tx.storeVisit.deleteMany({ where: { userId, launcher } })]);
      if (gone.some((g) => g.count)) await this.events.add(tx, [{ type: 'store.unlinked', userId, data: { store: launcher } }]);
    });
    return this.mine(userId);
  }

  /** Right after linking: which of our Steam games are theirs, all at once. Only ours are asked for. */
  private async syncSteam(userId: string, steamid: string) {
    const installs = await this.prisma.gameInstall.findMany({ where: { launcher: 'steam', status: 'ready' }, select: { productId: true } });
    if (!installs.length) return;
    type Games = { games?: { appid: number }[] };
    const { games } = await this.api<Games>('IPlayerService/GetOwnedGames', { steamid, include_played_free_games: true, include_free_sub: true, skip_unvetted_apps: false, appids_filter: installs.map((i) => Number(i.productId)) });
    for (const g of games ?? []) await this.keep(userId, String(g.appid), 'library');
  }

  /* ---------- does this player own the game? ---------- */

  async check(userId: string, gameSlug: string, wanted?: string, again = false): Promise<Ownership> {
    const [install] = await this.prisma.$queryRaw<Install[]>`
      SELECT "launcher"::text AS launcher, "productId", "title" FROM "GameInstall" WHERE "gameSlug" = ${gameSlug} AND "status" = 'ready'
      ORDER BY ("launcher"::text = ${launcherFrom(wanted) ?? ''}) DESC, ("lastLaunchedAt" IS NULL), cardinality("needs"), "launcher" LIMIT 1`;
    if (!install) return { state: 'store_checks', ok: true, launcher: null, message: '', storeUrl: null, account: null };
    const { name } = LAUNCHERS[install.launcher];
    const say = (state: OwnershipState, message: string, account: string | null = null): Ownership => ({
      state,
      ok: !['not_owned', 'link', 'private', 'busy'].includes(state),
      launcher: { id: install.launcher, name },
      message,
      storeUrl: storePage(install.launcher, install.productId, install.title),
      account,
    });

    if (install.launcher !== 'steam' || !this.key) {
      // "check again": the player bought it since, or signs in with another account this time
      if (again) await this.prisma.storeVisit.deleteMany({ where: { userId, launcher: install.launcher } });
      const [kept, visit] = await Promise.all([
        this.prisma.ownershipCheck.findUnique({ where: { userId_launcher_productId: { userId, launcher: install.launcher, productId: install.productId } } }),
        this.prisma.storeVisit.findUnique({ where: { userId_launcher: { userId, launcher: install.launcher } } }),
      ]);
      const recent = (d?: Date) => !!d && Date.now() - d.getTime() < VERDICT_MS;
      if (recent(kept?.checkedAt)) return say('owned', `${name} confirmed on ${day(kept!.checkedAt)} that you own ${install.title}. You sign in with the same account.`);
      if (recent(visit?.at)) return say('not_owned', `On ${day(visit!.at)} ${name} told us which games your account owns, and ${install.title} wasn't one of them.`);
      return say('store_checks', `Next, a small ${STORE[install.launcher]} sign-in window opens. You type your ID and password into ${STORE[install.launcher]}'s own app, and ${STORE[install.launcher]} tells us whether you own ${install.title}. Your session starts only after a yes.`);
    }

    const account = await this.prisma.storeAccount.findUnique({ where: { userId_launcher: { userId, launcher: 'steam' } } });
    if (!account) return say('link', 'Link your Steam account once, so we can see that you own the game before a machine is started.');
    const who = account.name ?? `…${account.externalId.slice(-4)}`;
    const yes = (how: string) => say(how === 'free' ? 'free' : 'owned', how === 'free' ? `${install.title} is free to play.` : `Steam confirms that ${who} owns ${install.title}.`, who);
    if (!again) {
      const [kept] = await this.prisma.$queryRaw<{ how: string }[]>`
        SELECT "how" FROM "OwnershipCheck" WHERE "userId" = ${userId} AND "launcher" = 'steam' AND "productId" = ${install.productId} AND "checkedAt" > clock_timestamp() - ${ms(FRESH_MS)}`;
      if (kept) return yes(kept.how);
    }

    let owned: boolean | null;
    try {
      owned = await this.steamOwns(account.externalId, install.productId);
      if (owned === false && (await this.steamFree(install.productId))) return yes(await this.keep(userId, install.productId, 'free'));
    } catch (e) {
      // no answer is not a yes: no machine is started before the store has confirmed the game
      this.log.error(`Steam didn't say whether ${install.productId} is owned: ${(e as Error).message}`);
      return say('busy', `Steam isn't answering right now, so we can't confirm ${install.title} yet. Nothing has been started. Please check again in a minute.`, who);
    }
    if (owned === null) return say('private', 'Steam hides your games from us. Set "Game details" to Public in your Steam privacy settings, then check again.', who);
    if (!owned) return say('not_owned', `The Steam account ${who} doesn't own ${install.title}.`, who);
    return yes(await this.keep(userId, install.productId, 'library'));
  }

  /** The same, for giving away a place in line or a machine: anything but a yes is refused. */
  async require(userId: string, gameSlug: string, wanted?: string): Promise<Ownership> {
    const o = await this.check(userId, gameSlug, wanted);
    if (o.ok) return o;
    await this.events.record([{ type: 'ownership.refused', userId, gameSlug, reason: o.state, sourceId: `owned:${userId}:${gameSlug}:${o.state}:${Math.floor(Date.now() / 600_000)}`, data: { store: o.launcher?.id ?? null } }]);
    const code = { not_owned: 'NOT_OWNED', link: 'LINK_STORE', private: 'LIBRARY_PRIVATE', busy: 'STORE_BUSY' }[o.state as 'not_owned' | 'link' | 'private' | 'busy'];
    throw new ForbiddenException({ code, message: o.message, store: o.launcher?.id, storeUrl: o.storeUrl });
  }

  private async keep(userId: string, productId: string, how: 'library' | 'free') {
    await this.prisma.$executeRaw`
      INSERT INTO "OwnershipCheck" ("userId", "launcher", "productId", "how", "checkedAt") VALUES (${userId}, 'steam', ${productId}, ${how}, clock_timestamp())
      ON CONFLICT ("userId", "launcher", "productId") DO UPDATE SET "how" = EXCLUDED."how", "checkedAt" = EXCLUDED."checkedAt"`;
    return how;
  }

  /* ---------- questions to Steam ---------- */

  private async ask(url: string, init: RequestInit = {}) {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`${new URL(url).pathname}: ${res.status}`);
    return res;
  }
  /** The key goes in a header, so it is in no address and in no log. */
  private async api<T>(path: string, input: object): Promise<T> {
    const res = await this.ask(`https://api.steampowered.com/${path}/v1/?${new URLSearchParams({ input_json: JSON.stringify(input) })}`, { headers: { 'x-webapi-key': this.key! } });
    return ((await res.json()) as { response: T }).response ?? ({} as T);
  }

  /** Only this one game is asked for. Null = the account's games are hidden. */
  private async steamOwns(steamid: string, appid: string): Promise<boolean | null> {
    type Games = { game_count?: number; games?: { appid: number }[] };
    const about = { steamid, include_played_free_games: true, include_free_sub: true, skip_unvetted_apps: false };
    const one = await this.api<Games>('IPlayerService/GetOwnedGames', { ...about, appids_filter: [Number(appid)] });
    if (one.games?.some((g) => String(g.appid) === appid)) return true;
    // "none of these" and "you may not look" can be the same empty answer: with all of them the two differ
    const all = await this.api<Games>('IPlayerService/GetOwnedGames', about);
    return typeof all.game_count === 'number' ? !!all.games?.some((g) => String(g.appid) === appid) : null;
  }

  private async steamFree(appid: string) {
    const res = await this.ask(`https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appid)}&filters=basic`);
    const all = (await res.json()) as Record<string, { success?: boolean; data?: { is_free?: boolean } }> | null;
    return all?.[appid]?.data?.is_free === true;
  }

  private async steamName(steamid: string): Promise<string | null> {
    try {
      const res = await this.ask(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?steamids=${steamid}`, { headers: { 'x-webapi-key': this.key! } });
      const { response } = (await res.json()) as { response?: { players?: { personaname?: string }[] } };
      return response?.players?.[0]?.personaname?.slice(0, 64) ?? null;
    } catch {
      return null; // only for display
    }
  }

  /* ---------- the link was started by this player ---------- */

  private sign(body: string) {
    return createHmac('sha256', `steam-link:${this.config.getOrThrow<string>('STREAM_TOKEN_SECRET')}`).update(body).digest('base64url');
  }
  private pass(userId: string) {
    const body = Buffer.from(JSON.stringify([userId, Date.now() + LINK_MS, randomBytes(9).toString('base64url')])).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }
  private passOk(pass: string | null, userId: string) {
    const [body, sign] = (pass ?? '').split('.');
    if (!body || !sign) return false;
    const [a, b] = [Buffer.from(sign), Buffer.from(this.sign(body))];
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    const [who, until] = JSON.parse(Buffer.from(body, 'base64url').toString()) as [string, number];
    return who === userId && until > Date.now();
  }
}
