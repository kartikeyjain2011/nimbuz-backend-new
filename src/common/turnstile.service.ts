import { ForbiddenException, Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MetricsService } from '../metrics/metrics.service';

/**
 * Cloudflare Turnstile bot check (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/).
 * Enforced only when TURNSTILE_SECRET_KEY is set. Each token is single-use and valid for 5 minutes.
 */
@Injectable()
export class TurnstileService {
  private readonly log = new Logger(TurnstileService.name);
  constructor(
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
  ) {}

  get enabled() {
    return !!this.config.get<string>('TURNSTILE_SECRET_KEY');
  }

  async assertHuman(token: string | undefined, ip?: string) {
    if (!this.enabled) return;
    if (!token) {
      this.metrics.turnstile.inc({ result: 'missing' });
      throw new ForbiddenException({ code: 'BOT_CHECK', message: 'Please complete the security check and try again' });
    }
    try {
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: this.config.get('TURNSTILE_SECRET_KEY'), response: token, ...(ip && { remoteip: ip }) }),
        signal: AbortSignal.timeout(8000),
      });
      const out = (await res.json()) as { success: boolean; 'error-codes'?: string[] };
      this.metrics.turnstile.inc({ result: out.success ? 'pass' : 'fail' });
      if (!out.success) throw new ForbiddenException({ code: 'BOT_CHECK', message: 'Security check failed — please try again' });
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
      // Cloudflare unreachable: fail open rather than block paying customers; it's logged and counted
      this.metrics.turnstile.inc({ result: 'error' });
      this.log.warn(`Turnstile verify unavailable: ${(e as Error).message}`);
    }
  }
}

@Global()
@Module({ providers: [TurnstileService], exports: [TurnstileService] })
export class TurnstileModule {}
