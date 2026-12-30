import { Injectable, Logger } from '@nestjs/common';
import { titleKey } from './titles';

type Assets = { asset_url_format?: string; library_capsule?: string; library_capsule_2x?: string; library_hero?: string; header?: string };
type Named = { description: string };
type Details = {
  type: string;
  name: string;
  short_description?: string;
  about_the_game?: string;
  genres?: Named[];
  developers?: string[];
  publishers?: string[];
  platforms?: Record<string, boolean>;
  metacritic?: { score: number };
  screenshots?: { path_full: string }[];
  release_date?: { coming_soon: boolean; date: string };
  required_age?: number | string;
};

export type StorePage = {
  steamAppId: number;
  poster?: string;
  backdrop?: string;
  about?: string;
  genres: string[];
  developers: string[];
  publishers: string[];
  screenshots: string[];
  metacritic?: number;
  releasedAt?: Date;
  /** share of positive reviews, on the scale of five that the website shows */
  rating?: number;
  ratingsCount?: number;
};

/**
 * The same game under another name in Steam's store. Checked by hand on 24 Dec 2026, and used for pictures and texts
 * only: it never decides which game an installed copy belongs to.
 */
const SAME_GAME: Record<string, number> = Object.fromEntries(
  (
    [
      ["Assassin's Creed 1", 15100], // Assassin's Creed: Director's Cut Edition
      ['Football Manager 2020', 1100600], // no longer sold, so the search doesn't list it
      ['Grand Theft Auto V', 271590], // Grand Theft Auto V Legacy
      ['HITMAN', 236870],
      ['NBA 2K21', 1225330],
      ['Nioh: The Complete Edition', 485510], // Nioh: Complete Edition
      ['Rise of the Tomb Raider: 20 Year Celebration', 391220], // Rise of the Tomb Raider
      ['Tomb Raider Game of the Year Edition', 203160], // Tomb Raider Game of the Year
    ] as const
  ).map(([title, id]) => [titleKey(title), id]),
);

const CDN = 'https://shared.akamai.steamstatic.com/store_item_assets/';

/** The store writes HTML into its texts. */
const plain = (html?: string) =>
  html
    ?.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h\d|li|ul)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim() || undefined;

/** Pictures and descriptions from Steam's public store. Needs no key. Used where RAWG has nothing, or isn't set up. */
@Injectable()
export class SteamStoreService {
  private readonly log = new Logger(SteamStoreService.name);

  private async get<T>(url: string): Promise<T | null> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return (await res.json()) as T;
      this.log.warn(`Steam store answered ${res.status}`);
    } catch (e) {
      this.log.warn(`Steam store: ${(e as Error).message}`);
    }
    return null;
  }

  /** A page to take pictures from when the store knows the game under another name. */
  known = (title: string): number | null => SAME_GAME[titleKey(title)] ?? null;

  /** The app with exactly this title. Another edition or a sequel is not a match: a wrong picture is worse than none. */
  async find(title: string): Promise<number | null> {
    const q = new URLSearchParams({ term: title.replace(/[:–-]/g, ' '), l: 'english', cc: 'IN' });
    const r = await this.get<{ items?: { type: string; name: string; id: number }[] }>(`https://store.steampowered.com/api/storesearch/?${q}`);
    const same = (r?.items ?? []).filter((x) => x.type === 'app' && titleKey(x.name) === titleKey(title));
    return same.length === 1 ? same[0].id : null;
  }

  async page(appId: number): Promise<StorePage | null> {
    const [d, a] = await Promise.all([
      this.get<Record<string, { success: boolean; data?: Details }>>(`https://store.steampowered.com/api/appdetails?${new URLSearchParams({ appids: String(appId), l: 'english', cc: 'IN' })}`),
      this.get<{ response?: { store_items?: { assets?: Assets; reviews?: { summary_filtered?: { review_count?: number; percent_positive?: number } } }[] } }>(
        `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify({ ids: [{ appid: appId }], context: { language: 'english', country_code: 'IN' }, data_request: { include_assets: true, include_reviews: true } }))}`,
      ),
    ]);
    const data = d?.[appId]?.data;
    const item = a?.response?.store_items?.[0];
    const assets = item?.assets;
    const reviews = item?.reviews?.summary_filtered;
    if (!data && !assets) return null;
    const url = (file?: string) => (file && assets?.asset_url_format ? CDN + assets.asset_url_format.replace('${FILENAME}', file) : undefined);
    const released = data?.release_date && !data.release_date.coming_soon ? new Date(`${data.release_date.date} UTC`) : null;
    return {
      steamAppId: appId,
      poster: url(assets?.library_capsule_2x ?? assets?.library_capsule),
      backdrop: url(assets?.library_hero) ?? data?.screenshots?.[0]?.path_full,
      about: plain(data?.short_description) ?? plain(data?.about_the_game)?.slice(0, 1200),
      genres: data?.genres?.map((g) => g.description) ?? [],
      developers: data?.developers ?? [],
      publishers: data?.publishers ?? [],
      screenshots: data?.screenshots?.slice(0, 6).map((s) => s.path_full) ?? [],
      metacritic: data?.metacritic?.score,
      releasedAt: released && !Number.isNaN(released.getTime()) ? released : undefined,
      ...(reviews?.review_count && reviews.percent_positive !== undefined && { rating: Math.round(reviews.percent_positive / 2) / 10, ratingsCount: reviews.review_count }),
    };
  }
}
