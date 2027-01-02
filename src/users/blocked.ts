import { ForbiddenException } from '@nestjs/common';

/** The team keeps this account from playing and from buying (ControlService). Why, only the team sees. */
export function refuseBlocked(user: { blockedAt: Date | null }) {
  if (user.blockedAt) throw new ForbiddenException({ code: 'ACCOUNT_BLOCKED', message: "Your account is on hold, so you can't play or buy a plan right now. Please write to us on the contact page." });
}
