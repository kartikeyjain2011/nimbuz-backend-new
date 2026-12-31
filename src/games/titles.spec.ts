import { launcherFrom, launchLink, libraryPath } from './launch-links';
import { cleanTitle, familyKey, kindOf, matchGame, titleKey, type KnownGame } from './titles';

const game = (title: string, steamAppId: number | null = null): KnownGame => ({ slug: titleKey(title), title, steamAppId });

describe('titles', () => {
  it('cleans what launchers write', () => {
    expect(cleanTitle('Need for Speed™ Heat ')).toBe('Need for Speed Heat');
    expect(cleanTitle('Tomb Raider GAME OF THE YEAR EDITION')).toBe('Tomb Raider Game of the Year Edition');
    expect(cleanTitle('HITMAN')).toBe('HITMAN');
    expect(cleanTitle('EA SPORTS FC 26')).toBe('EA SPORTS FC 26');
    expect(cleanTitle('STAR WARS Jedi - Survivor™')).toBe('STAR WARS Jedi - Survivor');
  });

  it('sees through spelling, not through editions', () => {
    expect(titleKey('WATCH_DOGS2')).toBe(titleKey('Watch_Dogs 2'));
    expect(titleKey("Assassin's Creed Shadows")).toBe(titleKey('Assassins Creed Shadows'));
    expect(titleKey('Battlefield™ V')).toBe(titleKey('Battlefield 5'));
    expect(titleKey('Rise of the Tomb Raider: 20 Year Celebration')).not.toBe(titleKey('Rise of the Tomb Raider'));
    expect(titleKey('God of War')).not.toBe(titleKey('God of War Ragnarök'));
    expect(titleKey('Mafia: Definitive Edition')).not.toBe(titleKey('Mafia II: Definitive Edition'));
  });

  it('knows which titles belong together', () => {
    expect(familyKey('Tomb Raider GAME OF THE YEAR EDITION')).toBe(familyKey('Tomb Raider'));
    expect(familyKey('Ori and the Blind Forest: Definitive Edition')).toBe(familyKey('Ori and the Blind Forest'));
    expect(familyKey('Shadow of the Tomb Raider: Definitive Edition')).not.toBe(familyKey('Rise of the Tomb Raider: 20 Year Celebration'));
    expect(familyKey('Shadow of the Tomb Raider: Definitive Edition')).not.toBe(familyKey('Tomb Raider'));
  });

  it('keeps add-ons, tools and test servers apart from games', () => {
    expect(kindOf('Dying Light 2 Stay Human: Bloody Ties', true)).toBe('addon');
    expect(kindOf('Cyberpunk 2077 Bonus Content', false)).toBe('extra');
    expect(kindOf('Cyberpunk 2077 - REDmod', true)).toBe('extra');
    expect(kindOf('Steamworks Common Redistributables', false)).toBe('tool');
    expect(kindOf("Tom Clancy's Rainbow Six Siege - Test Server", false)).toBe('test');
    expect(kindOf('Ghostrunner Demo', false)).toBe('demo');
    expect(kindOf('Demon Souls', false)).toBe('game');
  });
});

describe('matching', () => {
  const games = [game('Tomb Raider'), game('Cyberpunk 2077'), game('Alan Wake', 108710), game('Assassins Creed Shadows')];

  it('takes the Steam id first, then the exact title', () => {
    expect(matchGame('Alan Wake (old name)', 108710, games)).toEqual({ slug: 'alanwake', how: 'steam_id' });
    expect(matchGame('Alan Wake', null, games)).toEqual({ slug: 'alanwake', how: 'title' });
    expect(matchGame('Cyberpunk 2077', 1091500, games)).toEqual({ slug: 'cyberpunk2077', how: 'title' });
    expect(matchGame("Assassin's Creed Shadows", null, games)).toEqual({ slug: 'assassinscreedshadows', how: 'title' });
  });

  it('never merges Rise, Shadow and GOTY into Tomb Raider', () => {
    expect(matchGame('Tomb Raider GAME OF THE YEAR EDITION', null, games)).toEqual({ slug: null, how: 'new', similar: ['tombraider'] });
    expect(matchGame('Rise of the Tomb Raider: 20 Year Celebration', null, games)).toEqual({ slug: null, how: 'new', similar: [] });
    expect(matchGame('Shadow of the Tomb Raider: Definitive Edition', null, games)).toEqual({ slug: null, how: 'new', similar: [] });
  });

  it('leaves the same title with another Steam id for a person', () => {
    expect(matchGame('Alan Wake', 999, games)).toEqual({ slug: null, how: 'conflict', similar: ['alanwake'] });
  });
});

describe('launch links', () => {
  it('writes them the way each launcher does', () => {
    expect(launchLink({ launcher: 'steam', productId: '489830' })).toBe('steam://rungameid/489830');
    // the same as the shortcut Epic itself made for Amnesia: Rebirth
    expect(launchLink({ launcher: 'epic', namespace: 'b2df9b20c72446d690718965da41c7ad', productId: '97b5a984dfdd4f0ab638605ac1cc3169', appName: 'f59de18db4dc445f88ffeff24d081234' })).toBe(
      'com.epicgames.launcher://apps/b2df9b20c72446d690718965da41c7ad%3A97b5a984dfdd4f0ab638605ac1cc3169%3Af59de18db4dc445f88ffeff24d081234?action=launch&silent=true',
    );
    // the same as Ubisoft's own shortcut for Watch_Dogs 2
    expect(launchLink({ launcher: 'ubisoft', productId: '2688' })).toBe('uplay://launch/2688/0');
    expect(launchLink({ launcher: 'ea', productId: '198300' })).toBe('origin2://game/launch?offerIds=198300');
  });

  it('gives no link for ids that could carry something else', () => {
    for (const productId of ['', '0', '12;calc', '489830 -applaunch 1', '../1', '1?x=1']) expect(launchLink({ launcher: 'steam', productId })).toBeNull();
    expect(launchLink({ launcher: 'epic', namespace: 'a', productId: 'b', appName: 'c?action=install' })).toBeNull();
    expect(launchLink({ launcher: 'epic', namespace: '', productId: 'b', appName: 'c' })).toBeNull();
  });

  it('only accepts folders inside the library', () => {
    expect(libraryPath('EpicGames/GTAV/')).toBe('EpicGames\\GTAV');
    expect(libraryPath("SteamLibrary\\steamapps\\common\\Tom Clancy's Rainbow Six Siege")).toBe("SteamLibrary\\steamapps\\common\\Tom Clancy's Rainbow Six Siege");
    for (const bad of ['', 'C:\\Windows', '..\\Windows', 'a\\..\\..\\b', 'a\\\\b', 'a|b', 3, null]) expect(libraryPath(bad)).toBeNull();
  });

  it('understands the names the website uses', () => {
    expect(launcherFrom('Steam')).toBe('steam');
    expect(launcherFrom('Epic')).toBe('epic');
    expect(launcherFrom('ubisoft')).toBe('ubisoft');
    expect(launcherFrom('GOG')).toBeNull();
    expect(launcherFrom('')).toBeNull();
  });
});
