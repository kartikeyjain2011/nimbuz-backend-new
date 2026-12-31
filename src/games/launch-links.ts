import type { GameLauncher } from '@prisma/client';

/** The launchers a game can be started with, in the order they are offered. */
export const LAUNCHERS: Record<GameLauncher, { name: string }> = {
  steam: { name: 'Steam' },
  epic: { name: 'Epic Games' },
  ubisoft: { name: 'Ubisoft Connect' },
  ea: { name: 'EA app' },
};
export const LAUNCHER_IDS = Object.keys(LAUNCHERS) as GameLauncher[];
export const isLauncher = (v: unknown): v is GameLauncher => typeof v === 'string' && v in LAUNCHERS;

/** A second program that some games need on top of the launcher they are installed with. */
export const COMPANIONS: Record<string, string> = { ea: 'EA app', ubisoft: 'Ubisoft Connect', rockstar: 'Rockstar Games Launcher' };

/** What the website sends: our own id, or the name older pages use ("Steam", "Epic"). */
export function launcherFrom(v: string | undefined | null): GameLauncher | null {
  const s = v?.trim().toLowerCase();
  if (!s) return null;
  if (isLauncher(s)) return s;
  return LAUNCHER_IDS.find((id) => LAUNCHERS[id].name.toLowerCase().startsWith(s)) ?? null;
}

/** How a launcher names one of its games. Epic needs all three, the others only `productId`. */
export type LauncherIds = { launcher: GameLauncher; productId: string; namespace?: string; appName?: string };

const NUMBER = /^[1-9]\d{0,11}$/;
const EPIC_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The link that starts the game, built from its ids and nothing else. Null when an id doesn't look the way that
 * launcher writes it: then there is no link, and the game can't be started.
 */
export function launchLink({ launcher, productId, namespace = '', appName = '' }: LauncherIds): string | null {
  switch (launcher) {
    case 'steam':
      return NUMBER.test(productId) ? `steam://rungameid/${productId}` : null;
    case 'epic':
      return [namespace, productId, appName].every((id) => EPIC_ID.test(id)) ? `com.epicgames.launcher://apps/${namespace}%3A${productId}%3A${appName}?action=launch&silent=true` : null;
    case 'ubisoft':
      return NUMBER.test(productId) ? `uplay://launch/${productId}/0` : null;
    case 'ea':
      return NUMBER.test(productId) ? `origin2://game/launch?offerIds=${productId}` : null;
  }
}

/** EA has no address made from an id, so its few games are listed. */
const EA_PAGES: Record<string, string> = {
  '1028663': 'a-way-out',
  '16425677': 'ea-sports-fc/fc-26',
  '16050355': 'it-takes-two',
  '196787': 'need-for-speed/need-for-speed-unbound',
  '198300': 'starwars/jedi-survivor',
  '1011164': 'the-sims/the-sims-4',
  '1184493': 'skate',
};

/** Where the store sells the game: its own page, or the store's search when there is no page to be sure of. */
export function storePage(launcher: GameLauncher, productId: string, title: string): string {
  const q = encodeURIComponent(title.replace(/[™®©]/g, '').trim());
  switch (launcher) {
    case 'steam':
      return NUMBER.test(productId) ? `https://store.steampowered.com/app/${productId}/` : `https://store.steampowered.com/search/?term=${q}`;
    case 'epic':
      return `https://store.epicgames.com/en-US/browse?q=${q}&sortBy=relevancy&sortDir=DESC`;
    case 'ubisoft':
      return `https://store.ubisoft.com/search?q=${q}`;
    case 'ea':
      return `https://www.ea.com/games/${EA_PAGES[productId] ?? 'library'}`;
  }
}

/** A folder or program on the library, without the drive letter: `EpicGames\GTAV`. Null when it could lead anywhere else. */
export function libraryPath(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const parts = v.replaceAll('/', '\\').replace(/^\\+|\\+$/g, '').split('\\');
  const ok = parts.length > 0 && v.length <= 500 && parts.every((p) => p !== '' && p !== '.' && p !== '..' && !/[:*?"<>|\u0000-\u001f]/.test(p));
  return ok ? parts.join('\\') : null;
}
