import { ConfigService } from '@nestjs/config';
import { OutboxService } from '../../outbox/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import { GuestRepository } from '../../repositories/guest.repository';
import { SessionRepository } from '../../repositories/session.repository';
import { UserRepository } from '../../repositories/user.repository';
import { MeService } from './me.service';

describe('MeService (avatar_url & consent_area_ranks)', () => {
  it('returns avatar_url and consent_area_ranks, updates them cleanly, and strips PII on internal lookup', async () => {
    const users = new Map<
      string,
      {
        id: string;
        email: string | null;
        displayName: string;
        avatarUrl: string | null;
        consentAreaRanks: boolean;
        premium: boolean;
        createdAt: Date;
      }
    >([
      [
        'u_1',
        {
          id: 'u_1',
          email: 'secret@example.com',
          displayName: 'Aarav',
          avatarUrl: null,
          consentAreaRanks: false,
          premium: true,
          createdAt: new Date('2026-12-01T00:00:00Z'),
        },
      ],
    ]);

    const userRepo = {
      findById: async (id: string) => users.get(id) ?? null,
      updateProfile: async (
        id: string,
        patch: { displayName?: string; avatarUrl?: string | null; consentAreaRanks?: boolean },
      ) => {
        const u = users.get(id)!;
        const next = {
          ...u,
          ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
          ...(patch.avatarUrl !== undefined ? { avatarUrl: patch.avatarUrl } : {}),
          ...(patch.consentAreaRanks !== undefined
            ? { consentAreaRanks: patch.consentAreaRanks }
            : {}),
        };
        users.set(id, next);
        return next;
      },
      findPublicProfilesByIds: async (ids: string[]) =>
        ids
          .map((id) => users.get(id))
          .filter((u): u is NonNullable<typeof u> => Boolean(u))
          .map((u) => ({
            id: u.id,
            displayName: u.displayName,
            avatarUrl: u.avatarUrl,
            premium: u.premium,
            consentAreaRanks: u.consentAreaRanks,
          })),
    } as unknown as UserRepository;

    const meService = new MeService(
      userRepo,
      {} as GuestRepository,
      {} as SessionRepository,
      {} as OutboxService,
      {} as PrismaService,
      { get: () => 7 } as unknown as ConfigService,
    );

    const updated = await meService.updateProfile(
      { id: 'u_1', type: 'user', premium: true },
      {
        display_name: 'Aarav R',
        avatar_url: 'https://cdn.chalobhaage.in/avatars/u_1.png',
        consent_area_ranks: true,
      },
    );
    expect(updated.avatar_url).toBe('https://cdn.chalobhaage.in/avatars/u_1.png');
    expect(updated.consent_area_ranks).toBe(true);

    const publicProfiles = await meService.getPublicProfilesByIds(['u_1', 'missing']);
    expect(publicProfiles).toEqual([
      {
        id: 'u_1',
        display_name: 'Aarav R',
        avatar_url: 'https://cdn.chalobhaage.in/avatars/u_1.png',
        premium: true,
        consent_area_ranks: true,
      },
    ]);
    expect(publicProfiles[0]).not.toHaveProperty('email');
  });
});
