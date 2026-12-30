/** A launcher's title as players should see it: no ™ ® ©, no double spaces. */
export const cleanTitle = (raw: string) =>
  raw
    .replace(/[™®©]/g, '')
    .replace(/[\s\u00a0]+/g, ' ')
    .replace(/\bGAME OF THE YEAR EDITION\b/g, 'Game of the Year Edition')
    .replace(/ +([:,])/g, '$1')
    .trim();

const ROMAN: Record<string, string> = { ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9' };

const words = (title: string) =>
  cleanTitle(title)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\bpart i\b/g, 'part 1')
    .split(' ')
    .map((w) => ROMAN[w] ?? w);

/**
 * Two titles are the same game only when nothing but spelling differs: "WATCH_DOGS2" and "Watch_Dogs 2". Editions,
 * remasters and sequels are different games and stay apart.
 */
export const titleKey = (title: string) => words(title).join('');

const EDITION =
  /\b((the )?definitive edition|(the )?complete edition|game of the year( edition)?|goty( edition)?|ultimate edition|special edition|enhanced edition|legendary edition|reloaded edition|\d+ year celebration|remastered|remaster|redux|resynced)$/;

/** The title without its edition, to spot games that may be the same one ("Tomb Raider" and "Tomb Raider GOTY Edition"). */
export const familyKey = (title: string) => {
  let t = words(title).join(' ');
  for (let prev = ''; prev !== t; ) {
    prev = t;
    t = t.replace(EDITION, '').trim();
  }
  return (t || titleKey(title)).replaceAll(' ', '');
};

/** Things launchers list like games although they aren't: they stay in the database but off the website. */
const EXTRA = /\b(bonus content|soundtrack|art ?book|digital extras?|redmod|wallpapers?)\b/i;
const TOOL = /^(steamworks common redistributables|steam linux runtime|proton\b|directx|vc\+\+|steamvr$)|\b(dedicated server|sdk|redistributables?)$/i;
const TEST = /\b(test server|public test|beta branch|playtest)\b/i;

export type InstallKindName = 'game' | 'demo' | 'addon' | 'extra' | 'test' | 'tool';

/** `addon` is what the launcher itself says; the rest only shows in the title. */
export function kindOf(title: string, addon: boolean): InstallKindName {
  if (TOOL.test(title)) return 'tool';
  if (EXTRA.test(title)) return 'extra';
  if (addon) return 'addon';
  if (TEST.test(title)) return 'test';
  return /\bdemo$/i.test(title) ? 'demo' : 'game';
}

export type KnownGame = { slug: string; title: string; steamAppId: number | null };
export type Match = { slug: string; how: 'steam_id' | 'title' } | { slug: null; how: 'new' | 'conflict'; similar: string[] };

/**
 * Which game an installed copy belongs to. Never a guess: anything but the same Steam id or the same title becomes its
 * own game, and `similar` names the ones a person should compare it with. A same title with another Steam id is left
 * without a game until someone has looked.
 */
export function matchGame(title: string, steamAppId: number | null, games: readonly KnownGame[]): Match {
  if (steamAppId !== null) {
    const byId = games.find((g) => g.steamAppId === steamAppId);
    if (byId) return { slug: byId.slug, how: 'steam_id' };
  }
  const key = titleKey(title);
  const same = games.filter((g) => titleKey(g.title) === key);
  const free = same.filter((g) => steamAppId === null || g.steamAppId === null);
  if (free.length === 1 && same.length === 1) return { slug: free[0].slug, how: 'title' };
  if (same.length) return { slug: null, how: 'conflict', similar: same.map((g) => g.slug) };
  const family = familyKey(title);
  return { slug: null, how: 'new', similar: games.filter((g) => familyKey(g.title) === family).map((g) => g.slug) };
}
