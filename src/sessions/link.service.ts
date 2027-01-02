import { createHmac, randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import {
  GONE_MS,
  LinkGroups,
  networkOf,
  step,
  type Group,
  type LinkReport,
  type LinkShare,
} from './link-groups';

/** Whose session it is doesn't change; that it still runs is checked this often. */
const KNOWN_MS = 60_000;
/** Two reports of one line at the same moment: the later one looks again. */
const TRIES = 4;
/** The ABR server is close by. One that takes longer is not worth waiting for, and is left alone for a moment. */
const ABR_MS = 700;
const ABR_REST_MS = 10_000;
/** Writes only when nobody else has since it was read: every write leaves a new mark. */
const REPLACE = `local was = redis.call('HGET', KEYS[1], 'mark') or ''
if was ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'mark', ARGV[2], 'group', ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1`;

/**
 * Tells every stream how much of the player's internet line it may use. The ABR server decides that (abr-server/), where one
 * is set (ABR_URL, ABR_SECRET). Without it, or while it doesn't answer, it is decided here: where several API processes run
 * (production) the groups are in Redis. Without Redis, or when it doesn't answer, each process goes by the streams it sees itself, and
 * every stream still has its own control.
 */
@Injectable()
export class LinkService {
  private readonly groups = new LinkGroups();
  private readonly known = new Map<string, { userId: string; until: number }>();
  private readonly shared: boolean;
  private readonly log = new Logger('Link');
  private abrRestUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    const production = process.env.NODE_ENV === 'production';
    this.shared = redis.enabled && production;
    if (production && !this.shared && !process.env.ABR_URL)
      this.log.warn(
        'No Redis: streams on one internet line are only divided when they reach the same API process',
      );
  }

  async report(
    userId: string,
    id: string,
    ip: string | undefined,
    r: LinkReport,
  ): Promise<{ share: LinkShare | null }> {
    const now = Date.now();
    const known = this.known.get(id);
    if (!known || known.until <= now || known.userId !== userId) {
      const s = await this.prisma.playSession.findUnique({
        where: { id },
        select: { userId: true, status: true },
      });
      if (!s || s.userId !== userId || s.status !== 'running')
        throw new NotFoundException('Session not found');
      for (const [key, k] of this.known)
        if (k.until <= now) this.known.delete(key);
      this.known.set(id, { userId, until: now + KNOWN_MS });
    }
    const network = networkOf(ip);
    const asked = await this.askAbr(network, id, r);
    if (asked !== undefined) return { share: asked };
    const together = this.shared
      ? await this.together(network, id, r)
      : undefined;
    return {
      share:
        together === undefined
          ? this.groups.report(network, id, r, now)
          : together,
    };
  }

  /** Undefined = no ABR server, or it couldn't say. */
  private async askAbr(
    network: string,
    id: string,
    r: LinkReport,
  ): Promise<LinkShare | null | undefined> {
    const { ABR_URL: url, ABR_SECRET: secret } = process.env;
    if (!url || !secret || Date.now() < this.abrRestUntil) return undefined;
    const body = JSON.stringify({
      network,
      stream: id,
      goodputKbps: r.goodputKbps,
      lossPercent: r.lossPercent,
      targetFps: r.targetFps,
      height: r.height,
    });
    try {
      const res = await fetch(`${url}/v1/report`, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-nimbus-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
        },
        signal: AbortSignal.timeout(ABR_MS),
      });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      return ((await res.json()) as { share: LinkShare | null }).share;
    } catch (e) {
      this.log.warn(
        `no ABR server, deciding here for ${ABR_REST_MS / 1000} s: ${(e as Error).message}`,
      );
      this.abrRestUntil = Date.now() + ABR_REST_MS;
      return undefined;
    }
  }

  /** Undefined = Redis couldn't say. */
  private async together(
    network: string,
    id: string,
    r: LinkReport,
  ): Promise<LinkShare | null | undefined> {
    // the internet address itself stays with us
    const key = this.redis.key(`nimbus:line:${this.redis.blind(network)}`);
    for (let i = 0; i < TRIES; i++) {
      const read = await this.redis.attempt((c) =>
        c.hgetall<{ mark: string; group: Group }>(key),
      );
      if (!read) return undefined;
      const { group, share } = step(
        read.value?.group ?? null,
        id,
        r,
        Date.now(),
      );
      const wrote = await this.redis.attempt((c) =>
        c.eval(
          REPLACE,
          [key],
          [
            read.value?.mark ?? '',
            randomUUID(),
            JSON.stringify(group),
            String(GONE_MS * 2),
          ],
        ),
      );
      if (!wrote) return undefined;
      if (Number(wrote.value) === 1) return share;
    }
    return undefined;
  }
}
