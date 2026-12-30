import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth';

/**
 * Signed-in players are counted by account, everyone else by address. Mobile networks put thousands of players behind
 * one address, and the website's own server calls us for everybody: counted by address, they'd use up each other's
 * limit, and a player whose check-ins are refused loses the running game.
 */
@Injectable()
export class PlayerThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Request & { auth?: AuthUser }) {
    return req.auth ? `player:${req.auth.userId}` : super.getTracker(req);
  }
}
