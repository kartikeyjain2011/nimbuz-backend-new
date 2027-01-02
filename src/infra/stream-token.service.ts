import { createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type StreamClaims = {
  sid: string; // session id
  uid: string; // clerk user id
  vm: string; // VM name
  res: string; // max resolution for the plan
  fps: number; // max fps for the plan
  exp: number; // unix seconds
};

export type StreamVars = { vm: string; region: string; ip: string; publicIp?: string };

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * Short-lived HMAC ticket the browser hands to the streaming agent / signaling server.
 * STREAM_TOKEN_SECRET must be the same "stream ticket secret" the agent reads from the vault.
 * Format: base64url(json).base64url(hmac-sha256(secret, part1)).
 * With STREAM_PASS_PER_PC=true every PC has a secret of its own, made from ours: what one PC knows is worth nothing on another.
 */
@Injectable()
export class StreamTokenService {
  constructor(private readonly config: ConfigService) {}

  private get secret() {
    return this.config.getOrThrow<string>('STREAM_TOKEN_SECRET');
  }

  /** The secret of one PC, for its own settings. Null when all PCs share ours, which never leaves the vault. */
  ownSecret(vm: string) {
    return this.config.get<string>('STREAM_PASS_PER_PC') === 'true' ? createHmac('sha256', this.secret).update(`stream-pass:${vm}`).digest('hex') : null;
  }

  private sign(body: string, vm: unknown) {
    return createHmac('sha256', (typeof vm === 'string' && this.ownSecret(vm)) || this.secret).update(body).digest();
  }

  issue(claims: Omit<StreamClaims, 'exp'>, ttlSeconds = 120) {
    const body = b64url(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
    return `${body}.${b64url(this.sign(body, claims.vm))}`;
  }

  verify(token: string): StreamClaims | null {
    const looked = this.inspect(token);
    return looked.reason === 'ok' ? looked.claims : null;
  }

  /** Why a pass was refused. An expired pass still carries its claims; a bad signature does not. */
  inspect(token: string): { claims: StreamClaims | null; reason: 'ok' | 'malformed' | 'bad_signature' | 'expired' } {
    const parts = token.split('.');
    const [body, sig] = parts;
    if (!body || !sig || parts.length !== 2) return { claims: null, reason: 'malformed' };
    // which PC it is for has to be read before the check, because that decides the secret. Nothing else is believed until then
    let vm: unknown;
    try {
      vm = (JSON.parse(Buffer.from(body, 'base64url').toString()) as { vm?: unknown } | null)?.vm;
    } catch {
      /* checked below */
    }
    const expected = this.sign(body, vm);
    let given: Buffer;
    try {
      given = Buffer.from(sig, 'base64url');
    } catch {
      return { claims: null, reason: 'malformed' };
    }
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { claims: null, reason: 'bad_signature' };
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as StreamClaims;
      if (!claims?.sid || !claims.uid || typeof claims.exp !== 'number') return { claims: null, reason: 'malformed' };
      if (claims.exp <= Date.now() / 1000) return { claims, reason: 'expired' };
      return { claims, reason: 'ok' };
    } catch {
      return { claims: null, reason: 'malformed' };
    }
  }

  /**
   * Placeholders: {vm} {region} {ip} (pod IP) {public_ip} {dashed_ip} (public IP with dots → dashes).
   * Direct-to-VM on this cluster: wss://ip-{dashed_ip}.stream.playnimbuz.com:8443/ws
   */
  private fill(tpl: string, v: StreamVars) {
    const pub = v.publicIp ?? v.ip;
    return tpl
      .replaceAll('{vm}', v.vm)
      .replaceAll('{region}', v.region)
      .replaceAll('{ip}', v.ip)
      .replaceAll('{public_ip}', pub)
      .replaceAll('{dashed_ip}', pub.replaceAll('.', '-'));
  }

  /** Direct agent URL (needs the VM's public IP for {dashed_ip}). Null if the template needs a public IP we don't have. */
  directUrl(v: StreamVars) {
    const tpl = this.config.get<string>('STREAM_DIRECT_URL_TEMPLATE') ?? 'wss://ip-{dashed_ip}.stream.playnimbuz.com:8443/ws';
    if (/\{(dashed_ip|public_ip)\}/.test(tpl) && !v.publicIp) return null;
    return this.fill(tpl, v);
  }

  /**
   * A signaling server that passes messages on, for PCs without an address of their own. Live has none: every PC is reached through
   * this API's own door. Empty = there is none. Never a name of ours that nobody looks after: the player's pass goes there.
   */
  signalingUrl(v: StreamVars) {
    const tpl = this.config.get<string>('STREAM_SIGNALING_URL') ?? '';
    return this.fill(tpl, v);
  }
}
