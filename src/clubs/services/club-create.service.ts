import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ClubStatus,
  MemberRole,
  MemberStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateClubDto } from '../dto';
import { NotificationsService } from '../../notifications/notifications.service';
import { ActivityFeedService } from '../../activities/activity-feed.service';
import { ClubInputService } from './club-input.service';

/** Creates a club together with its first ADMIN member. */
@Injectable()
export class ClubCreateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubInput: ClubInputService,
    private readonly notificationsService: NotificationsService,
    private readonly activityFeedService: ActivityFeedService
  ) {}

  /**
   * Create a new club
   */
  async createClub(creatorId: string, role: Role, dto: CreateClubDto) {
    const { schedules, socialLinks, hostUserId, hostName, ...clubData } = dto;
    const isAdmin = role === Role.ADMIN;

    // The leader ("Trưởng nhóm") is a Vmito account whenever there is one: an
    // admin-picked user becomes the owner, everyone else owns what they
    // create. `hostName` is kept only for an admin setting a club up for
    // someone not on Vmito yet; a typed name next to a real account is what
    // made the club page show a name nobody could find.
    const hostId = (isAdmin && hostUserId?.trim()) || creatorId;
    const provisionalHostName =
      isAdmin && hostId === creatorId ? hostName?.trim() || null : null;
    if (hostId !== creatorId) await this.clubInput.ensureUserExists(hostId);

    // Check for duplicate name
    const existing = await this.prisma.club.findUnique({
      where: {
        hostId_name: { hostId, name: dto.name },
      },
    });

    if (existing) {
      throw new ConflictException('A club with this name already exists');
    }

    // Validate venue exists if provided
    if (dto.defaultVenueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.defaultVenueId },
      });
      if (!venue) {
        throw new NotFoundException('Venue not found');
      }
    }

    this.clubInput.validateRequiredLevels(dto.requiredLevels);

    // All clubs are approved immediately upon creation
    const clubStatus = ClubStatus.APPROVED;

    // Fetch venue info for searchTerms if defaultVenueId provided
    let venueInfo = '';
    if (dto.defaultVenueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.defaultVenueId },
        select: { name: true, address: true, district: true, city: true },
      });
      if (venue) {
        venueInfo = `${venue.name} ${venue.address} ${venue.district || ''} ${venue.city || ''}`;
      }
    }

    const club = await this.prisma.$transaction(async (tx) => {
      const slug = await this.clubInput.uniqueClubSlug(dto.name);
      const club = await tx.club.create({
        data: {
          ...clubData,
          hostId,
          hostName: provisionalHostName,
          slug,
          isPublic: dto.isPublic ?? true,
          status: clubStatus,
          ...(schedules?.length && {
            schedules: {
              create: schedules.map((s) => ({
                dayOfWeek: s.dayOfWeek,
                startTime: s.startTime,
                endTime: s.endTime,
                notes: s.notes,
                isActive: s.isActive ?? true,
              })),
            },
          }),
          ...(socialLinks !== undefined && {
            socialLinks: socialLinks as unknown as Prisma.InputJsonValue,
          }),
          searchTerms: this.clubInput.generateSearchTerms(
            dto.name,
            provisionalHostName,
            dto.description,
            dto.location,
            venueInfo
          ),
        },
        include: {
          schedules: true,
          defaultVenue: {
            select: {
              id: true,
              name: true,
              address: true,
              district: true,
              city: true,
              newAddress: true,
              newDistrict: true,
              newCity: true,
              numberOfCourts: true,
            },
          },
        },
      });

      // The owner is the club's first ADMIN member, unless the club waits
      // for a provisional leader who has no account yet.
      if (!provisionalHostName) {
        await tx.clubMember.create({
          data: {
            clubId: club.id,
            userId: hostId,
            role: MemberRole.ADMIN,
            status: MemberStatus.ACTIVE,
          },
        });
      }

      return club;
    });

    // Notify creator that club was created successfully
    await this.notificationsService.createForUser(
      hostId,
      'CLUB',
      'club_creation_approved',
      '',
      {
        clubId: club.id,
        clubSlug: club.slug,
        clubName: club.name,
        action: 'club_creation_approved',
      },
      {
        dedupeKey: `club:${club.id}:creation-approved`,
        conflictMode: 'ONCE',
      }
    );

    await this.activityFeedService.postClubCreated(club, hostId);

    return club;
  }
}
