import { Injectable, NotFoundException } from '@nestjs/common';
import { ClerkService } from '../auth/auth';
import { RigsService } from '../infra/rigs.service';
import { tail } from '../outside/service-checks';
import { PrismaService } from '../prisma/prisma.service';
import { endEverything } from '../sessions/end-everything';
import { ActivityLog } from '../activity/activity-log.service';

type ClerkUserLike = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  imageUrl?: string;
  image_url?: string;
  primaryEmailAddress?: { emailAddress: string } | null;
  email_addresses?: { id: string; email_address: string }[];
  primary_email_address_id?: string;
  first_name?: string | null;
  last_name?: string | null;
  createdAt?: number;
  created_at?: number;
};

/** Clerk has no such account (any more). */
export class AccountGone extends NotFoundException {
  constructor(userId: string) {
    super(`no account ${tail(userId)}`);
  }
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clerk: ClerkService,
    private readonly rigs: RigsService,
    private readonly events: ActivityLog,
  ) {}

  /** Normalises both the SDK object and the raw webhook payload. */
  private fromClerk(u: ClerkUserLike) {
    const first = u.firstName ?? u.first_name;
    const last = u.lastName ?? u.last_name;
    const email = u.primaryEmailAddress?.emailAddress ?? u.email_addresses?.find((e) => e.id === u.primary_email_address_id)?.email_address ?? null;
    return {
      email,
      name: [first, last].filter(Boolean).join(' ') || null,
      username: u.username ?? null,
      imageUrl: u.imageUrl ?? u.image_url ?? null,
    };
  }

  /** The player's row, and the sign-up in the log when it's new. Clerk's notice and their first visit can come at the same time. Sends nobody a mail. */
  upsertFromClerk(u: ClerkUserLike) {
    const data = this.fromClerk(u), signedUp = u.createdAt ?? u.created_at;
    return this.prisma.$transaction(async (tx) => {
      // at Clerk an address belongs to one account at a time. A row that still has it is out of date: that account got another
      // address, or was deleted and this is the same person signing up again. It would keep them out for good
      if (data.email) await tx.user.updateMany({ where: { email: data.email, id: { not: u.id } }, data: { email: null } });
      const { count } = await tx.user.createMany({ data: [{ id: u.id, ...data, ...(signedUp && { createdAt: new Date(signedUp) }) }], skipDuplicates: true });
      if (count) {
        await tx.userStats.createMany({ data: [{ userId: u.id }], skipDuplicates: true });
        await this.events.add(tx, [{ type: 'user.created', userId: u.id, sourceId: `user:${u.id}`, data: { signedUpAt: signedUp ? new Date(signedUp).toISOString() : null } }]);
      }
      return tx.user.update({ where: { id: u.id }, data });
    });
  }

  /** Is our row what Clerk says? */
  isCurrent(u: ClerkUserLike, row: { email: string | null; name: string | null; username: string | null; imageUrl: string | null }) {
    const now = this.fromClerk(u);
    return now.email === row.email && now.name === row.name && now.username === row.username && now.imageUrl === row.imageUrl;
  }

  /** Make sure a local row exists for this Clerk user (first API call after sign-up). */
  async ensure(userId: string) {
    const existing = await this.prisma.user.findUnique({ where: { id: userId } });
    if (existing) return existing;
    const account = await this.clerk.find(userId);
    if (!account) throw new AccountGone(userId);
    return this.upsertFromClerk(account);
  }

  async me(userId: string) {
    await this.ensure(userId);
    return this.prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { subscription: true, stats: true, devices: { orderBy: { lastSeenAt: 'desc' } } } });
  }

  async update(userId: string, dto: { name?: string; username?: string; phone?: string; dateOfBirth?: string }) {
    await this.ensure(userId);
    if (dto.name !== undefined || dto.username !== undefined) {
      const [firstName, ...rest] = (dto.name ?? '').trim().split(/\s+/);
      await this.clerk.client.users.updateUser(userId, {
        ...(dto.name !== undefined && { firstName, lastName: rest.join(' ') }),
        ...(dto.username !== undefined && { username: dto.username }),
      });
    }
    return this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.username !== undefined && { username: dto.username }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
        ...(dto.dateOfBirth !== undefined && { dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : null }),
      },
    });
  }

  /** The account is gone at Clerk. Ends what is still running first, or its machine would stay taken. Invoices and payments stay. */
  remove(userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await endEverything(tx, userId, this.rigs, this.events);
      return tx.user.deleteMany({ where: { id: userId } });
    });
  }
}
