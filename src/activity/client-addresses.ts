import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Who is at the other end: as much as the request itself says. */
export type Client = { ip: string | null; country: string | null; userAgent: string | null };

/** An address the way the database writes it. Null for anything else, like an account id. */
export function plainIp(ip: string | undefined | null): string | null {
  const v = (ip ?? '').trim().replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '');
  return isIP(v) ? v : null;
}

/** `ip` is what our own proxy says, never what the browser claims. The country comes from Cloudflare. */
export function clientOf(req: { headers: IncomingHttpHeaders }, ip: string | undefined): Client {
  const country = String(req.headers['cf-ipcountry'] ?? '').toUpperCase();
  return {
    ip: plainIp(ip),
    country: /^[A-Z][A-Z0-9]$/.test(country) && country !== 'XX' ? country : null,
    userAgent: req.headers['user-agent']?.slice(0, 400) || null,
  };
}

/**
 * From where somebody played. Personal data: only admins see it (ReportController), it goes with the account and after
 * ADDRESS_KEEP_DAYS, and it is never part of an event, because events leave for Kafka.
 */
@Injectable()
export class ClientAddresses {
  private readonly log = new Logger(ClientAddresses.name);
  constructor(private readonly prisma: PrismaService) {}

  /** The page (`session`) or the picture (`stream`) of a session. Never holds up or fails what the player is doing. */
  async session(via: 'session' | 'stream', userId: string, sessionId: string, c: Client): Promise<void> {
    if (!c.ip) return;
    await this.prisma.$executeRaw`
      INSERT INTO "ClientAddress" ("via", "userId", "sessionId", "ip", "country", "userAgent")
      SELECT ${via}, s."userId", s."id", ${c.ip}::inet, ${c.country}, ${c.userAgent} FROM "PlaySession" s WHERE s."id" = ${sessionId} AND s."userId" = ${userId}
      ON CONFLICT ("sessionId", "via", "ip") DO UPDATE SET "lastAt" = clock_timestamp(), "times" = "ClientAddress"."times" + 1,
        "country" = COALESCE(EXCLUDED."country", "ClientAddress"."country"), "userAgent" = COALESCE(EXCLUDED."userAgent", "ClientAddress"."userAgent")`.catch((e: Error) => this.log.error(`address of session ${sessionId}: ${e.message}`));
  }
}

/** Addresses kept for one event. Someone who tries from thousands of places doesn't fill the table. */
const MOST = 50;

/** From where an attempt came that was written down as the event `sourceId`. */
export const attemptFrom = (db: PrismaService, sourceId: string, ip: string) => db.$executeRaw`
  INSERT INTO "ClientAddress" ("via", "userId", "eventId", "ip")
  SELECT 'tamper', e."userId", e."id", ${ip}::inet FROM "PlayEvent" e
  WHERE e."sourceId" = ${sourceId} AND (SELECT count(*) FROM "ClientAddress" a WHERE a."eventId" = e."id" AND a."ip" <> ${ip}::inet) < ${MOST}
  ON CONFLICT ("eventId", "ip") DO UPDATE SET "lastAt" = clock_timestamp(), "times" = "ClientAddress"."times" + 1`;
