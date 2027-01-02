import { clockJump } from '../sessions/facts';
import type { LaunchFacts } from './launch.rules';

/**
 * What a player tried on a PC and Windows refused (the rules of the locked seat, AppLocker). The PC only says what it saw: the name of
 * the program, what kind of folder it lies in, who tried to start it, and how often (deploy/agent/nimbuz-library.ps1, Read-Refused).
 * What that means is decided here. It comes from inside the PC: who gets administrator rights there could hide it.
 */
export const PLACES = ['system', 'programs', 'game', 'library', 'user', 'appdata', 'temp', 'app', 'other'] as const;
export type Place = (typeof PLACES)[number];
export type Refused = { program: string; place: Place; times: number; startedBy: string | null; signed: boolean };
export type Attempts = { refused: Refused[]; /** different programs the PC had no more room for */ more: number; stream: { from: string; to: string } | null; clock: { seconds: number; /** the time it is on that PC now */ reportedAt: string } | null };

/** `tamper`: somebody has to look at it. `rig`: an ordinary event. Null: not worth a line. */
export type Meaning = 'tamper' | 'rig' | null;

/**
 * Refused all the time without anybody doing anything. Looked up on 2 January 2027: 58 idle PCs, 45 sessions of December, the five
 * stores at their sign-in. Windows itself and the EA app start rundll32; the others are Steam's own look at the graphics driver.
 */
const HARMLESS: { place: Place; program: RegExp }[] = [
  { place: 'system', program: /^rundll32\.exe$/ },
  { place: 'programs', program: /^(gl|vulkan)driverquery(64)?\.exe$|^steamsysinfo\.exe$/ },
];

/**
 * Windows' tools that only a person opens. None of the 102 stores and games on our PCs carries one of these names, and no task of
 * Windows starts them for a player. Left out on purpose, because stores or games do start them: cmd, powershell, regedit (the EA app),
 * reg, wmic, explorer, notepad, control, msiexec, netsh, cscript, wscript, mshta, certutil, schtasks.
 */
const ONLY_PEOPLE = new Set(
  ['taskmgr', 'mmc', 'msconfig', 'perfmon', 'resmon', 'eventvwr', 'powershell_ise', 'runas', 'mstsc', 'msra', 'quickassist', 'diskpart', 'takeown', 'ftp', 'tftp', 'telnet', 'finger', 'ssh', 'scp', 'sftp', 'wsl', 'bash', 'cmstp', 'presentationhost', 'xwizard', 'odbcconf', 'forfiles'].map((n) => `${n}.exe`),
);

/** Known tools for cheating or for looking into other programs. "injector" alone isn't one: a store's overlay has such a program. */
const CHEAT_TOOLS = /^cheat ?engine|^(x(32|64|96)|olly)dbg|^ida(64|q|q64|w)?\.exe$|^dnspy|^reclass|^(process ?hacker|system ?informer)|^(procexp|procmon|psexec)(64)?a?\.exe$|^wemod|^artmoney|^extreme ?injector/;
/** "Some Game v1.0 Plus 12 Trainer.exe" */
const TRAINER = /\btrainer\b/;

/** Windows opens some tools for a combination of keys, and in a game that is pressed by accident: crouch, sprint and menu are
 *  Ctrl+Shift+Esc. The locked seat swallows these keys, so this is only for the day when it doesn't. */
const BY_KEYS = /^(winlogon|launchtm|utilman|atbroker|sethc)\.exe$/;

/** In doubt an ordinary event: a wrong alarm is worse than none. */
export function meaning(r: Pick<Refused, 'program' | 'place' | 'signed' | 'startedBy'>): Meaning {
  if (HARMLESS.some((h) => h.place === r.place && h.program.test(r.program))) return null;
  if (r.place === 'system') return ONLY_PEOPLE.has(r.program) && !BY_KEYS.test(r.startedBy ?? '') ? 'tamper' : 'rig';
  if (r.place === 'app') return 'rig'; // Windows opens its own apps by itself, e.g. the game bar
  if (CHEAT_TOOLS.test(r.program) || (!r.signed && TRAINER.test(r.program))) return 'tamper';
  // desktop, documents, downloads and the like: no store and no game starts a program from there. What they use is "appdata" and "temp"
  return r.place === 'user' ? 'tamper' : 'rig';
}

const whole = (v: unknown, most: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.min(Math.trunc(v), most) : 0);
/** A file's name and nothing else. A player can call a file what they like: no mail address gets into the log, and no endless name. */
const fileName = (v: unknown) =>
  typeof v === 'string'
    ? v
        .split(/[\\/]/)
        .pop()!
        .replace(/\p{C}/gu, '')
        .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '(mail address)')
        .trim()
        .toLowerCase()
        .slice(0, 60)
    : '';

/** Nothing here may cost a session: what can't be right is left out, and the rest counts. Null = nothing to tell. */
export function readAttempts(f: Pick<LaunchFacts, 'refused' | 'streamChanged' | 'clockJump'>, now = Date.now()): Attempts | null {
  const said = (f.refused ?? {}) as { list?: unknown; more?: unknown };
  const all = new Map<string, Refused>();
  for (const x of Array.isArray(said.list) ? said.list.slice(0, 100) : []) {
    const r = (x ?? {}) as Record<string, unknown>;
    const program = fileName(r.program), place = PLACES.find((p) => p === r.place), times = whole(r.times, 1_000_000);
    if (!program || !place || !times) continue;
    const had = all.get(`${program}|${place}`);
    if (had) had.times = Math.min(had.times + times, 1_000_000);
    else all.set(`${program}|${place}`, { program, place, times, startedBy: fileName(r.by) || null, signed: r.signed === true });
  }
  const s = (f.streamChanged ?? {}) as Record<string, unknown>, print = (v: unknown) => (typeof v === 'string' && /^[0-9a-f]{8,64}$/i.test(v) ? v.toLowerCase() : null);
  const from = print(s.from), to = print(s.to);
  // a clock that is right afterwards was put right: a PC that stood still for a while, or a wrong time when Windows started
  const c = (f.clockJump ?? {}) as Record<string, unknown>, far = (v: unknown, most: number): v is number => typeof v === 'number' && Math.abs(v) >= 120 && Math.abs(v) < most;
  const reportedAt = far(c.seconds, 1e12) && far(c.now, 8e15) ? new Date(c.now).toISOString() : null;
  const clock = reportedAt && clockJump(reportedAt, now, null) ? { seconds: Math.trunc(c.seconds as number), reportedAt } : null;
  const a: Attempts = { refused: [...all.values()], more: whole(said.more, 1_000_000), stream: from && to && from !== to ? { from, to } : null, clock };
  return a.refused.length || a.more || a.stream || a.clock ? a : null;
}

const WHERE: Record<string, string> = { system: 'from Windows', programs: 'an installed program', game: "in the game's folder", library: 'in the game library', user: "in the player's own folder", appdata: "in the player's data folder", temp: 'in a temporary folder', app: 'a Windows app', other: 'elsewhere on the PC', many: '' };
/** One sentence for people: `taskmgr.exe, from Windows, 3 times`. */
export const inWords = (r: { program: string; place: string; times: number }) => [r.program, WHERE[r.place] ?? r.place, r.times > 1 && `${r.times} times`].filter(Boolean).join(', ');
