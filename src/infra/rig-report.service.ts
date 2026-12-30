import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ActivityLog, type NewActivity } from '../activity/activity-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { retrying, type Tx } from '../prisma/sql';
import { clockJump, crashCode, gameMismatch, metricGapSeconds } from '../sessions/facts';

/** What a machine says about itself (deploy/agent/report-health.ps1). Everything but the name may be missing. */
export type RigReport = {
  vm: string;
  /** the machine's own clock */
  at?: string;
  /** Windows started then */
  bootedAt?: string;
  cpuPercent?: number;
  memoryPercent?: number;
  gpuPercent?: number;
  encoderPercent?: number;
  gpuMemMiB?: number;
  gpuTempC?: number;
  cpuTempC?: number;
  /** the stream program: version, file hash and when it started */
  hostVersion?: string;
  hostSha256?: string;
  hostStartedAt?: string;
  secureBoot?: boolean;
  testSigning?: boolean;
  /** the game that is running; with an exit code, the one that just closed */
  processName?: string;
  processPath?: string;
  exitCode?: number;
  pipelineError?: string;
};

type Live = { id: string; userId: string; gameSlug: string; regionId: string; runningAt: Date | null };
type Known = { bootedAt: Date | null; hostVersion: string | null; hostSha256: string | null; hostStartedAt: Date | null; secureBoot: boolean | null; testSigning: boolean | null; program: string | null; programFor: string | null };

const date = (v: string | undefined) => (v && Number.isFinite(Date.parse(v)) ? new Date(v) : null);
const inRange = (v: number | undefined, min: number, max: number) => (typeof v === 'number' && v >= min && v <= max ? v : null);

/**
 * Turns the reports of a machine into measurements of the session on it, and into events when something changed:
 * another game, a crash, a restart, or a machine that isn't set up the way it was.
 */
@Injectable()
export class RigReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
  ) {}

  async ingest(r: RigReport) {
    return retrying(() =>
      this.prisma.$transaction(async (tx) => {
        const [rig] = await tx.$queryRaw<Known[]>`
          SELECT "bootedAt", "hostVersion", "hostSha256", "hostStartedAt", "secureBoot", "testSigning", "program", "programFor" FROM "Rig" WHERE "name" = ${r.vm} FOR NO KEY UPDATE`;
        if (!rig) return { ok: true, sessionId: null }; // signed, but not one of the machines players get
        const session = await this.liveOn(tx, r.vm);
        const about = { userId: session?.userId ?? null, regionId: session?.regionId ?? null, sessionId: session?.id ?? null, gameSlug: session?.gameSlug ?? null, rigName: r.vm };
        const events: NewActivity[] = [...this.machine(r, rig, about, session), ...(await this.program(tx, r, rig, about))];
        if (r.pipelineError?.trim()) events.push({ type: 'crash.pipeline', ...about, data: { error: r.pipelineError.trim().slice(0, 500) } });
        if (session) events.push(...(await this.measure(tx, r, session, about)));
        await this.events.add(tx, events);
        return { ok: true, sessionId: session?.id ?? null };
      }),
    );
  }

  private async liveOn(tx: Tx, vm: string) {
    const [s] = await tx.$queryRaw<Live[]>`SELECT "id", "userId", "gameSlug", "regionId", "runningAt" FROM "PlaySession" WHERE "status" IN ('starting', 'running') AND "vmName" = ${vm}`;
    return s ?? null;
  }

  /** Restarted in the middle of a session? Still the programs and the protection it had? */
  private machine(r: RigReport, was: Known, about: Omit<NewActivity, 'type'>, session: Live | null): NewActivity[] {
    const events: NewActivity[] = [];
    // on our clock, however wrong the machine's own is
    const off = r.at && date(r.at) ? Date.now() - Date.parse(r.at) : 0;
    // machines are started for a session, so only a start after the first picture means that it went down
    const again = (before: Date | null, started: Date | null) =>
      !!session?.runningAt && !!before && !!started && Math.abs(started.getTime() - before.getTime()) > 10_000 && started.getTime() + off > session.runningAt.getTime();
    if (again(was.bootedAt, date(r.bootedAt))) events.push({ type: 'crash.machine_restart', ...about, data: { startedAt: r.bootedAt! } });
    else if (again(was.hostStartedAt, date(r.hostStartedAt))) events.push({ type: 'crash.stream_restart', ...about, data: { startedAt: r.hostStartedAt! } });

    const newVersion = !!r.hostVersion && !!was.hostVersion && r.hostVersion !== was.hostVersion;
    if (newVersion) events.push({ type: 'rig.changed', ...about, data: { what: 'stream program', from: was.hostVersion, to: r.hostVersion! } });
    // the same version with another file is not an update
    else if (r.hostSha256 && was.hostSha256 && r.hostSha256 !== was.hostSha256) events.push({ type: 'tamper.machine_changed', ...about, reason: 'stream_program', data: { version: r.hostVersion ?? null, from: was.hostSha256, to: r.hostSha256 } });
    if (was.secureBoot && r.secureBoot === false) events.push({ type: 'tamper.machine_changed', ...about, reason: 'secure_boot_off' });
    if (was.testSigning === false && r.testSigning) events.push({ type: 'tamper.machine_changed', ...about, reason: 'test_signing_on' });
    return events;
  }

  /** Which game runs, once per game and session; and how it ended. */
  private async program(tx: Tx, r: RigReport, was: Known, about: Omit<NewActivity, 'type'>): Promise<NewActivity[]> {
    const name = r.processName?.trim() || r.processPath?.split(/[/\\]/).pop() || null;
    const closed = typeof r.exitCode === 'number';
    const running = closed ? null : name;
    await tx.$executeRaw`
      UPDATE "Rig" SET "reportedAt" = clock_timestamp(), "bootedAt" = COALESCE(${date(r.bootedAt)}, "bootedAt"), "hostVersion" = COALESCE(${r.hostVersion ?? null}, "hostVersion"), "hostSha256" = COALESCE(${r.hostSha256 ?? null}, "hostSha256"),
        "hostStartedAt" = COALESCE(${date(r.hostStartedAt)}, "hostStartedAt"), "secureBoot" = COALESCE(${r.secureBoot ?? null}::boolean, "secureBoot"), "testSigning" = COALESCE(${r.testSigning ?? null}::boolean, "testSigning"),
        "program" = ${running}, "programFor" = ${running && about.sessionId}
      WHERE "name" = ${r.vm}`;
    if (closed && name) {
      const code = crashCode(r.exitCode!);
      return [{ type: code ? 'crash.process_exit' : 'rig.game_closed', ...about, reason: code, data: { program: name, exitCode: Math.trunc(r.exitCode!) } }];
    }
    if (!running || (running === was.program && (about.sessionId ?? null) === was.programFor)) return [];
    const game = about.gameSlug ? await tx.game.findUnique({ where: { slug: about.gameSlug }, select: { title: true, executable: true } }) : null;
    const events: NewActivity[] = [{ type: 'rig.game', ...about, data: { program: running, path: r.processPath ?? null, title: game?.title ?? null } }];
    if (gameMismatch(game?.executable, running, r.processPath)) events.push({ type: 'tamper.game_mismatch', ...about, data: { expected: game!.executable, program: running } });
    return events;
  }

  /** CPU, GPU and memory at our clock's time. Values that can't be right are left out, not corrected. */
  private async measure(tx: Tx, r: RigReport, s: Live, about: Omit<NewActivity, 'type'>): Promise<NewActivity[]> {
    const v = {
      cpu: inRange(r.cpuPercent, 0, 100),
      memory: inRange(r.memoryPercent, 0, 100),
      gpu: inRange(r.gpuPercent, 0, 100),
      encoder: inRange(r.encoderPercent, 0, 100),
      gpuMem: inRange(r.gpuMemMiB, 0, 1_000_000),
      // 0 °C is what a virtual GPU answers when there is no sensor
      gpuTemp: inRange(r.gpuTempC, 1, 150),
      cpuTemp: inRange(r.cpuTempC, 1, 150),
    };
    const [before] = await tx.$queryRaw<{ at: Date; reportedAt: Date | null }[]>`SELECT "at", "reportedAt" FROM "HostSample" WHERE "sessionId" = ${s.id} ORDER BY "at" DESC LIMIT 1`;
    const events: NewActivity[] = [];
    const now = new Date();
    const jump = clockJump(r.at, now.getTime(), before?.reportedAt?.getTime() ?? null);
    if (jump) events.push({ type: 'tamper.clock_jump', ...about, sourceId: `clock:${s.id}:${jump.backwards ? now.getTime() : 'skewed'}`, data: { reportedAt: new Date(jump.reportedMs).toISOString(), skewed: jump.skewed, backwards: jump.backwards } });
    const gap = metricGapSeconds(before?.at ?? null, now, s.runningAt);
    if (gap) events.push({ type: 'tamper.metric_gap', ...about, data: { seconds: gap } });
    if (Object.values(v).some((x) => x !== null)) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "HostSample" ("sessionId", "at", "reportedAt", "vmName", "cpuPercent", "memoryPercent", "gpuPercent", "encoderPercent", "gpuMemMiB", "gpuTempC", "cpuTempC")
        VALUES (${s.id}, clock_timestamp(), ${date(r.at)}, ${r.vm}, ${v.cpu}, ${v.memory}, ${v.gpu}, ${v.encoder}, ${v.gpuMem === null ? null : Math.round(v.gpuMem)}, ${v.gpuTemp}, ${v.cpuTemp}) ON CONFLICT DO NOTHING`);
    }
    return events;
  }
}
