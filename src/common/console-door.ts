import { decodeJwt, verifyJwt } from '@clerk/backend/jwt';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const KEEP_KEYS_MS = 3_600_000;
/** A pass signed with a key we don't know may be one with a new key: then we ask, but not more often than this. */
const ASK_AGAIN_MS = 30_000;

/**
 * In front of the team's console stands Cloudflare Access. Whoever it lets in gets a pass, signed by Cloudflare, and the
 * console sends it along with every question (X-Console-Pass). So the account of an admin alone, should somebody get hold
 * of it, doesn't open a single number here.
 *
 * CONSOLE_ACCESS_URL and CONSOLE_ACCESS_AUD name the door. Without them nobody gets in on live; a developer's machine has none.
 */
@Injectable()
export class ConsoleDoor {
  private readonly log = new Logger(ConsoleDoor.name);
  private readonly url?: string;
  private readonly audience?: string;
  private readonly open: boolean;
  private keys = new Map<string, JsonWebKey>();
  private askedAt = 0;
  private asking: Promise<void> | null = null;

  constructor(config: ConfigService) {
    this.url = config.get<string>('CONSOLE_ACCESS_URL')?.trim().replace(/\/$/, '') || undefined;
    this.audience = config.get<string>('CONSOLE_ACCESS_AUD')?.trim() || undefined;
    const there = !!this.url && !!this.audience;
    this.open = !there && config.get('NODE_ENV') !== 'production';
    if (!there && !this.open) this.log.warn("CONSOLE_ACCESS_URL / CONSOLE_ACCESS_AUD are not set: the team's console gets no answers");
  }

  async letsIn(pass: string | string[] | undefined): Promise<boolean> {
    if (this.open) return true;
    if (!this.url || !this.audience || typeof pass !== 'string') return false;
    try {
      const { kid } = decodeJwt(pass).header as { kid: string };
      const key = await this.key(kid);
      if (!key) return false;
      const claims = (await verifyJwt(pass, { key })) as { iss?: string; aud?: string | string[] };
      return claims.iss === this.url && [claims.aud].flat().includes(this.audience);
    } catch {
      return false;
    }
  }

  private async key(kid: string) {
    const known = this.keys.has(kid);
    if (Date.now() - this.askedAt > (known ? KEEP_KEYS_MS : ASK_AGAIN_MS)) this.asking ??= this.ask().finally(() => (this.asking = null));
    // whoever comes while somebody else is asking waits for the same answer. With a key we know there is nothing to wait for
    if (!known && this.asking) await this.asking;
    return this.keys.get(kid);
  }

  /** Cloudflare doesn't answer: the keys we have stay good. */
  private async ask() {
    this.askedAt = Date.now();
    try {
      const res = await fetch(`${this.url}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`${res.status}`);
      const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
      this.keys = new Map(keys.map((k) => [k.kid, k]));
    } catch (e) {
      this.log.warn(`the keys of the console's door: ${(e as Error).message}`);
    }
  }
}
