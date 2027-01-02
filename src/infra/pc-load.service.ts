import { lookup } from 'node:dns/promises';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

/** What a GPU server says about its cards and the PCs on them (GET /pcs of the "cards" collector). */
export type CardsAnswer = { cards?: { card: string; temperature?: number | null; use?: number | null; watts?: number | null }[]; pcs?: { vm?: string; card?: string; use?: number | null; encoder?: number | null; memoryMiB?: number | null }[] };
export type PcLoad = { gpu: number | null; encoder: number | null; gpuMem: number | null; gpuTemp: number | null };

const EVERY_MS = 10_000;
/** Two API processes measure: whoever comes second finds a fresh row and adds none. */
const FRESH_S = 7;
const TIMEOUT_MS = 5_000;
/** Processors of a PC by its size (stream-manager/pool.mjs). */
export const CPUS: Record<string, number> = { standard: 8, performance: 16 };

const within = (v: unknown, most: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= most ? v : null);

/** Name of the PC → its load. Values that can't be right are left out, not corrected. */
export function loadOf(answers: CardsAnswer[]): Map<string, PcLoad> {
  const all = new Map<string, PcLoad>();
  for (const a of answers) {
    const temperature = new Map((a.cards ?? []).map((c) => [String(c.card), within(c.temperature, 150)]));
    for (const p of a.pcs ?? [])
      if (p.vm) all.set(p.vm, { gpu: within(p.use, 100), encoder: within(p.encoder, 100), gpuMem: within(p.memoryMiB, 1_000_000), gpuTemp: temperature.get(String(p.card)) || null });
  }
  return all;
}

/**
 * How hard the PC of every running session works, every 10 seconds: graphics card, its video encoder and memory, processor.
 * Asked at our servers (graphics driver, virtualisation), never inside the PC, so a player can't change what it says.
 * Goes into HostSample; the summary of a finished session and the numbers for Grafana come from there.
 */
@Injectable()
export class PcLoadService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(PcLoadService.name);
  private timer?: NodeJS.Timeout;
  private closing = false;
  private trouble = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.get('CARDS_URL')) return this.log.log('CARDS_URL is not set: nobody measures the graphics cards of the PCs');
    const next = () => {
      this.timer = setTimeout(
        () =>
          void this.measure()
            .then(() => this.say(''), (e: Error) => this.say(e.message))
            .finally(() => !this.closing && next()),
        EVERY_MS,
      );
    };
    next();
  }

  onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.timer);
  }

  /** Once when it starts to fail, once when it is over. */
  private say(trouble: string) {
    if (trouble && !this.trouble) this.log.warn(`load of the PCs: ${trouble}`);
    if (!trouble && this.trouble) this.log.log('load of the PCs: measured again');
    this.trouble = trouble;
  }

  /** Returns how many sessions got a new row. Without a player nothing is asked. */
  async measure(): Promise<number> {
    const live = await this.prisma.$queryRaw<{ id: string; vm: string; tier: string | null }[]>`
      SELECT s."id", s."vmName" AS vm, r."tier"::text AS tier FROM "PlaySession" s LEFT JOIN "Rig" r ON r."name" = s."vmName"
      WHERE s."status" = 'running' AND s."vmName" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "HostSample" h WHERE h."sessionId" = s."id" AND h."at" > clock_timestamp() - ${FRESH_S}::int * interval '1 second')`;
    if (!live.length) return 0;
    const [cards, cpu] = await Promise.all([this.cards(), this.cpu(live).catch(() => new Map<string, number>())]);
    const rows = live.flatMap(({ id, vm, tier }) => {
      const load = cards.get(vm);
      const cores = cpu.get(vm);
      if (!load && cores === undefined) return [];
      return [{ id, vm, ...(load ?? { gpu: null, encoder: null, gpuMem: null, gpuTemp: null }), cpu: cores === undefined ? null : Math.min(100, Math.round((cores / (CPUS[tier ?? ''] ?? 8)) * 1000) / 10) }];
    });
    if (!rows.length) throw new Error(`no answer about ${live.map((l) => l.vm).join(', ')}`);
    return this.prisma.$executeRaw`
      INSERT INTO "HostSample" ("sessionId", "at", "vmName", "cpuPercent", "gpuPercent", "encoderPercent", "gpuMemMiB", "gpuTempC")
      SELECT x."id", clock_timestamp(), x."vm", x."cpu", x."gpu", x."encoder", round(x."gpuMem")::int, x."gpuTemp"
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x("id" text, "vm" text, "cpu" float8, "gpu" float8, "encoder" float8, "gpuMem" float8, "gpuTemp" float8)
      JOIN "PlaySession" s ON s."id" = x."id" AND s."status" = 'running'
      WHERE NOT EXISTS (SELECT 1 FROM "HostSample" h WHERE h."sessionId" = x."id" AND h."at" > clock_timestamp() - ${FRESH_S}::int * interval '1 second')
      ON CONFLICT DO NOTHING`;
  }

  private seen: { at: number; all: Promise<{ servers: CardsAnswer[]; cpu: Map<string, number> }> } | null = null;
  /** Every card and every PC as they are now, played on or not. For the console: however many look, the servers are asked every few seconds. */
  everything(names: string[]) {
    if (!this.seen || Date.now() - this.seen.at > 4_000) this.seen = { at: Date.now(), all: Promise.all([this.ask().catch(() => []), this.cpu(names.map((vm) => ({ vm }))).catch(() => new Map<string, number>())]).then(([servers, cpu]) => ({ servers, cpu })) };
    return this.seen.all;
  }

  private async cards() {
    return loadOf(await this.ask());
  }

  /** Every server behind the name answers for its own cards. One that is silent doesn't take the others with it. */
  private async ask(): Promise<CardsAnswer[]> {
    if (!this.config.get('CARDS_URL')) return [];
    const url = new URL(this.config.getOrThrow<string>('CARDS_URL'));
    const servers = await lookup(url.hostname, { all: true });
    const answers = await Promise.allSettled(
      servers.map(async ({ address, family }) => {
        const at = new URL(url);
        at.hostname = family === 6 ? `[${address}]` : address;
        const res = await fetch(at, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) throw new Error(`${res.status}`);
        return (await res.json()) as CardsAnswer;
      }),
    );
    return answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : []));
  }

  /** Processor time of the last minutes in whole processors. Once a minute is all there is of it. */
  private async cpu(live: { vm: string }[]) {
    const base = this.config.get<string>('NUMBERS_URL');
    const names = live.map((l) => l.vm).filter((v) => /^[a-z0-9-]+$/.test(v));
    if (!base || !names.length) return new Map<string, number>();
    const query = `sum by (vm) (rate(kubevirt_vmi_cpu_usage_seconds_total{vm=~"${names.join('|')}"}[3m]))`;
    const res = await fetch(`${base}/api/v1/query?query=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const answer = (await res.json()) as { data?: { result?: { metric: { vm?: string }; value: [number, string] }[] } };
    return new Map((answer.data?.result ?? []).flatMap((r) => (r.metric.vm && Number.isFinite(Number(r.value[1])) ? [[r.metric.vm, Number(r.value[1])] as const] : [])));
  }
}
