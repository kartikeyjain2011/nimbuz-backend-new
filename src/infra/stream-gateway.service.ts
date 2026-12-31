import type { IncomingMessage, Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { BeforeApplicationShutdown, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { StreamPassService } from './stream-pass.service';

const PORT = 8443;
const CONNECT_MS = 6_000;
const ROUTE = /^\/v1\/stream\/([a-z0-9][a-z0-9.-]{0,199})$/;
/** What the PC needs of the browser's request. Nothing else is passed on. */
const PASS_ON = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol', 'origin', 'user-agent'];

/** Which PC a request is for, and with which pass. Null = not one of ours. */
export function wantedPc(url: string | undefined): { vm: string; token: string } | null {
  let u: URL;
  try {
    u = new URL(url ?? '', 'http://x');
  } catch {
    return null;
  }
  const vm = ROUTE.exec(u.pathname)?.[1];
  const token = u.searchParams.get('token');
  return vm && token && token.length < 4096 ? { vm, token } : null;
}

/** The same request, for the PC. */
export function requestForPc(req: Pick<IncomingMessage, 'headers'>, ip: string, token: string) {
  const own = PASS_ON.flatMap((h) => (typeof req.headers[h] === 'string' && !/[\r\n]/.test(req.headers[h] as string) ? [`${h}: ${req.headers[h] as string}`] : []));
  return [`GET /ws?token=${encodeURIComponent(token)} HTTP/1.1`, `Host: ${ip}:${PORT}`, 'Connection: Upgrade', 'Upgrade: websocket', ...own, '', ''].join('\r\n');
}

/**
 * The door to the PCs: wss://<this API>/v1/stream/<pc>?token=<pass>. PCs have no address of their own on the internet and
 * no certificate; the browser agrees on the connection with its PC through here. Picture, sound and input don't pass here,
 * they go through the media relay (turn.ts). Only the player of the session that runs on the PC gets in, and any API
 * process can take any connection.
 */
@Injectable()
export class StreamGatewayService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger(StreamGatewayService.name);
  private readonly open = new Set<Duplex>();
  private readonly origins: string[];

  constructor(
    private readonly http: HttpAdapterHost,
    private readonly passes: StreamPassService,
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.origins = (config.get<string>('CORS_ORIGINS') ?? '').split(',').map((s) => s.trim());
  }

  onApplicationBootstrap() {
    (this.http.httpAdapter?.getHttpServer() as Server | undefined)?.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.enter(req, socket, head));
  }

  /** The server only closes once these have ended. The player's page connects again by itself. */
  beforeApplicationShutdown() {
    for (const s of this.open) s.destroy();
  }

  private async enter(req: IncomingMessage, browser: Duplex, head: Buffer) {
    browser.on('error', () => browser.destroy());
    const refuse = (code: number, why: string) => browser.end(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    try {
      const want = wantedPc(req.url);
      if (!want || req.headers.upgrade?.toLowerCase() !== 'websocket') return refuse(404, 'Not Found');
      // a page of someone else must not use a player's pass
      if (req.headers.origin && !this.origins.includes(req.headers.origin)) return refuse(403, 'Forbidden');
      const claims = await this.passes.check(want.token, String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',').pop()?.trim());
      if (!claims || claims.vm !== want.vm) return refuse(403, 'Forbidden');
      const rig = await this.prisma.rig.findUnique({ where: { name: want.vm }, select: { publicIp: true, sessionId: true, provider: true } });
      if (rig?.provider !== 'managed' || !rig.publicIp || rig.sessionId !== claims.sid) return refuse(404, 'Not Found');
      if (browser.destroyed) return;
      this.join(browser, head, rig.publicIp, requestForPc(req, rig.publicIp, want.token), want.vm, refuse);
    } catch (e) {
      this.log.error(`a player could not be let in: ${(e as Error).message}`);
      refuse(500, 'Internal Server Error');
    }
  }

  private join(browser: Duplex, head: Buffer, ip: string, request: string, vm: string, refuse: (code: number, why: string) => void) {
    const pc: Socket = connect({ host: ip, port: PORT, noDelay: true });
    let up = false;
    const timer = setTimeout(() => pc.destroy(new Error('no answer')), CONNECT_MS);
    pc.once('connect', () => {
      up = true;
      clearTimeout(timer);
      pc.setKeepAlive(true, 30_000);
      pc.write(request);
      if (head.length) pc.write(head);
      this.open.add(browser);
      browser.pipe(pc);
      pc.pipe(browser);
    });
    pc.once('error', (e) => {
      if (!up) this.log.warn(`${vm} can't be reached: ${e.message}`);
    });
    pc.once('close', () => {
      clearTimeout(timer);
      if (up) browser.destroy();
      else refuse(502, 'Bad Gateway');
    });
    browser.once('close', () => {
      this.open.delete(browser);
      pc.destroy();
    });
  }
}
