import { describe, expect, it } from 'vitest';
import { inWords, meaning, readAttempts, type Place } from './attempts.rules';

const what = (program: string, place: Place, signed = true, startedBy: string | null = null) => meaning({ program, place, signed, startedBy });

describe('what a refused program means', () => {
  it('only sure signs of a person count as tampering', () => {
    for (const p of ['taskmgr.exe', 'mmc.exe', 'msconfig.exe', 'eventvwr.exe', 'runas.exe', 'powershell_ise.exe', 'mstsc.exe']) expect([p, what(p, 'system')]).toEqual([p, 'tamper']);
    for (const p of ['cheatengine-x86_64.exe', 'cheat engine.exe', 'x64dbg.exe', 'ida64.exe', 'ida.exe', 'processhacker.exe', 'system informer.exe', 'procexp64.exe', 'procmon.exe', 'psexec.exe', 'wemod.exe', 'dnspy.exe']) expect([p, what(p, 'appdata', false)]).toEqual([p, 'tamper']);
    expect(what('cyberpunk 2077 v1.0 plus 25 trainer.exe', 'temp', false)).toBe('tamper');
    expect(what('taskmgr.exe', 'system', true, 'steam.exe')).toBe('tamper');
    // a combination of keys that is pressed by accident in a game
    expect(what('taskmgr.exe', 'system', true, 'launchtm.exe')).toBe('rig');
    // the player's own folders: no store and no game starts a program from the desktop, the documents or the downloads
    expect(what('anything.exe', 'user', false)).toBe('tamper');
  });

  it('what stores, games or Windows start by themselves never does', () => {
    // seen in EA's own parts, in the game Control, in Steam, Epic and many games (2 January 2027)
    for (const p of ['cmd.exe', 'powershell.exe', 'regedit.exe', 'reg.exe', 'wmic.exe', 'explorer.exe', 'notepad.exe', 'control.exe', 'msiexec.exe', 'netsh.exe', 'cscript.exe', 'wscript.exe', 'mshta.exe', 'certutil.exe', 'schtasks.exe', 'regsvr32.exe', 'osk.exe']) expect([p, what(p, 'system')]).toEqual([p, 'rig']);
    expect(what('msedge.exe', 'programs')).toBe('rig'); // a page that a store wanted to open
    expect(what('gta5.exe', 'library', false)).toBe('rig'); // another game, picked in the store
    expect(what('someupdate.exe', 'game', false)).toBe('rig');
    expect(what('setup.exe', 'temp', false)).toBe('rig');
    expect(what('own.exe', 'appdata', false)).toBe('rig');
    expect(what('windows.immersivecontrolpanel', 'app')).toBe('rig');
  });

  it('what happens all the time gets no line at all', () => {
    expect(what('rundll32.exe', 'system')).toBeNull();
    for (const p of ['gldriverquery.exe', 'gldriverquery64.exe', 'vulkandriverquery.exe', 'vulkandriverquery64.exe', 'steamsysinfo.exe']) expect([p, what(p, 'programs', false)]).toEqual([p, null]);
    // only there: the same name somewhere else is somebody's own program
    expect(what('rundll32.exe', 'appdata', false)).toBe('rig');
    expect(what('rundll32.exe', 'user', false)).toBe('tamper');
  });

  it('a name that only looks like a tool is no alarm', () => {
    // all of these are real programs of our stores and games
    for (const p of ['overlayinjector.exe', 'eaanticheat.gameservicelauncher.exe', 'eaanticheat.installer.exe', 'easyanticheat_setup.exe', 'easyanticheat_eos_setup.exe', 'ubisoftanticheatinstaller.exe', 'steam_monitor.exe', 'launcherpatcher.exe', 'pvrtextool.exe', 'patchprogress.exe'])
      for (const place of ['programs', 'game', 'library', 'appdata', 'temp'] as const) expect([p, place, what(p, place, false)]).toEqual([p, place, 'rig']);
    expect(what('idaho.exe', 'library', false)).toBe('rig');
    expect(what('trainersim.exe', 'library', false)).toBe('rig');
    expect(what('trainer.exe', 'library', true)).toBe('rig'); // signed by somebody: a game of that name
  });
});

describe('what the PC says about it', () => {
  const list = (...l: unknown[]) => readAttempts({ refused: { list: l, more: 0 } });

  it('is taken over, with the name of the file and nothing else', () => {
    expect(list({ program: 'TaskMgr.exe', place: 'system', times: 3, by: 'steam.exe', signed: true })).toEqual({ refused: [{ program: 'taskmgr.exe', place: 'system', times: 3, startedBy: 'steam.exe', signed: true }], more: 0, stream: null, clock: null });
    // a whole path, a mail address, control characters, endless names: nothing of that gets through
    const [a] = list({ program: 'C:\\Users\\Somebody\\Documents\\x.exe', place: 'user', times: 1 })!.refused;
    expect(a).toMatchObject({ program: 'x.exe', startedBy: null, signed: false });
    expect(list({ program: 'jane.doe@mail.example.exe', place: 'user', times: 1 })!.refused[0].program).toBe('(mail address)');
    expect(list({ program: `a\u0000\u202e\n${'b'.repeat(500)}.exe`, place: 'temp', times: 1 })!.refused[0].program).toBe('a' + 'b'.repeat(59));
  });

  it('never breaks anything, whatever it is', () => {
    for (const refused of [undefined, null, 'x', 7, [], {}, { list: 'x' }, { list: [null, 5, 'x', {}, { program: 5 }, { program: 'x.exe', place: 'moon', times: 1 }, { program: 'x.exe', place: 'temp', times: -1 }, { program: 'x.exe', place: 'temp', times: 'many' }, { program: '  ', place: 'temp', times: 1 }], more: 'lots' }]) expect(readAttempts({ refused })).toBeNull();
    expect(readAttempts({ refused: { list: [null, { program: 'ok.exe', place: 'temp', times: 1.9 }], more: Infinity } })).toMatchObject({ refused: [{ program: 'ok.exe', times: 1 }], more: 0 });
    expect(readAttempts({ refused: { list: Array.from({ length: 5000 }, (_, i) => ({ program: `${i}.exe`, place: 'temp', times: 1 })) } })!.refused).toHaveLength(100);
  });

  it('a clock that jumps by two minutes, and another stream program', () => {
    const now = Date.parse('2027-01-02T12:00:00Z'), jump = (seconds: unknown, off: unknown) => readAttempts({ clockJump: { seconds, now: typeof off === 'number' ? now + off * 1000 : off } }, now);
    expect(jump(-3600.4, -3600)).toMatchObject({ clock: { seconds: -3600, reportedAt: '2027-01-02T11:00:00.000Z' } });
    expect(jump(119, 119)).toBeNull();
    expect(jump(3600, 1.5)).toBeNull(); // right afterwards: Windows has corrected itself, e.g. after the PC stood still
    for (const bad of ['x', null, undefined, NaN, Infinity, 1e300, {}]) expect([jump(bad, 3600), jump(3600, bad)]).toEqual([null, null]);
    for (const clockJump of [7200, 'x', null, []]) expect(readAttempts({ clockJump })).toBeNull();
    expect(readAttempts({ streamChanged: { from: '36814F653603F185', to: '36814f653603f185' } })).toBeNull();
    expect(readAttempts({ streamChanged: { from: '36814F653603F185', to: 'AAAA4F653603F185' } })).toMatchObject({ stream: { from: '36814f653603f185', to: 'aaaa4f653603f185' } });
    for (const streamChanged of ['x', { from: 5, to: 6 }, { from: '36814F653603F185' }, { from: '<script>', to: 'AAAA4F653603F185' }]) expect(readAttempts({ streamChanged })).toBeNull();
  });

  it('can be said in one sentence', () => {
    expect(inWords({ program: 'taskmgr.exe', place: 'system', times: 3 })).toBe('taskmgr.exe, from Windows, 3 times');
    expect(inWords({ program: 'own.exe', place: 'user', times: 1 })).toBe("own.exe, in the player's own folder");
    expect(inWords({ program: 'other programs', place: 'many', times: 14 })).toBe('other programs, 14 times');
  });
});
