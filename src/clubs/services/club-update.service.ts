import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MemberRole, MemberStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateClubDto } from '../dto';
import { ActivityFeedService } from '../../activities/activity-feed.service';
import { ClubChangeNotifierService } from './club-change-notifier.service';
import { ClubInputService } from './club-input.service';

/** Edits a club, including handing it to a new leader. */
@Injectable()
export class ClubUpdateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubInput: ClubInputService,
    private readonly activityFeedService: ActivityFeedService,
    private readonly changeNotifier: ClubChangeNotifierService
  ) {}

  /**
   * Update a club
   */
  async updateClub(
    clubId: string,
    userId: string,
    userRole: Role | undefined,
    dto: UpdateClubDto
  ) {
    const club = await this.prisma.club.findFirst({
      where: {
        id: clubId,
        ...(userRole === Role.ADMIN
          ? {}
          : {
              OR: [
                { hostId: userId },
                {
                  members: {
                    some: {
                      userId: userId,
                      role: MemberRole.ADMIN,
                      status: MemberStatus.ACTIVE,
                    },
                  },
                },
              ],
            }),
      },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const { schedules, socialLinks, hostUserId, hostName, ...updateData } = dto;
    const leaderData = await this.resolveLeaderUpdate(
      club,
      userRole,
      hostUserId,
      hostName,
      dto.name
    );
    const clubData = { ...updateData, ...leaderData };
    const ownerId = leaderData.hostId ?? club.hostId;

    // Check for duplicate name if name is being changed
    if (dto.name && dto.name !== club.name && ownerId === club.hostId) {
      const existing = await this.prisma.club.findUnique({
        where: {
          hostId_name: { hostId: club.hostId, name: dto.name },
        },
      });

      if (existing) {
        throw new ConflictException('A club with this name already exists');
      }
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

    // If schedules provided, delete old and create new in transaction
    if (schedules !== undefined) {
      const updatedClub = await this.prisma.$transaction(async (tx) => {
        await tx.clubSchedule.deleteMany({ where: { clubId } });

        // Fetch current club info for searchTerms calculation
        const currentClub = await tx.club.findUnique({
          where: { id: clubId },
          select: {
            name: true,
            hostName: true,
            description: true,
            location: true,
            defaultVenueId: true,
          },
        });

        // Fetch venue info if exists
        let venueInfo = '';
        const venueId = clubData.defaultVenueId || currentClub?.defaultVenueId;
        if (venueId) {
          const venue = await tx.venue.findUnique({
            where: { id: venueId },
            select: { name: true, address: true, district: true, city: true },
          });
          if (venue) {
            venueInfo = `${venue.name} ${venue.address} ${venue.district || ''} ${venue.city || ''}`;
          }
        }

        return tx.club.update({
          where: { id: clubId },
          data: {
            ...clubData,
            ...(schedules.length > 0 && {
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
            ...(clubData.name ||
            clubData.description ||
            clubData.location ||
            clubData.hostName
              ? {
                  searchTerms: this.clubInput.generateSearchTerms(
                    clubData.name || currentClub?.name || '',
                    clubData.hostName !== undefined
                      ? clubData.hostName
                      : currentClub?.hostName,
                    clubData.description !== undefined
                      ? clubData.description
                      : currentClub?.description,
                    clubData.location !== undefined
                      ? clubData.location
                      : currentClub?.location,
                    venueInfo
                  ),
                }
              : {}),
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
      });

      this.notifyNewLeader(club, updatedClub, userId);
      await this.postClubUpdateActivity(club, updatedClub, dto, userId);

      return updatedClub;
    }

    // Fetch current club info for searchTerms calculation
    const currentClub = await this.prisma.club.findUnique({
      where: { id: clubId },
      select: {
        name: true,
        hostName: true,
        description: true,
        location: true,
        defaultVenueId: true,
      },
    });

    // Fetch venue info if exists
    let venueInfo = '';
    const venueId = clubData.defaultVenueId || currentClub?.defaultVenueId;
    if (venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: venueId },
        select: { name: true, address: true, district: true, city: true },
      });
      if (venue) {
        venueInfo = `${venue.name} ${venue.address} ${venue.district || ''} ${venue.city || ''}`;
      }
    }

    const updatedClub = await this.prisma.club.update({
      where: { id: clubId },
      data: {
        ...clubData,
        ...(socialLinks !== undefined && {
          socialLinks: socialLinks as unknown as Prisma.InputJsonValue,
        }),
        ...(clubData.name ||
        clubData.description ||
        clubData.location ||
        clubData.hostName
          ? {
              searchTerms: this.clubInput.generateSearchTerms(
                clubData.name || currentClub?.name || '',
                clubData.hostName !== undefined
                  ? clubData.hostName
                  : currentClub?.hostName,
                clubData.description !== undefined
                  ? clubData.description
                  : currentClub?.description,
                clubData.location !== undefined
                  ? clubData.location
                  : currentClub?.location,
                venueInfo
              ),
            }
          : {}),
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

    this.notifyNewLeader(club, updatedClub, userId);
    await this.postClubUpdateActivity(club, updatedClub, dto, userId);

    return updatedClub;
  }

  /**
   * The leader fields an edit may write. Only a system admin changes the
   * leader: picking an account makes it the owner (and an ADMIN member) and
   * drops any typed name; a typed name stays only while the club has no
   * leader account. Club managers send `hostName` from older app versions;
   * it is ignored so it can no longer hide the owner's real name.
   */
  private async resolveLeaderUpdate(
    club: { id: string; hostId: string; name: string },
    userRole: Role | undefined,
    hostUserId: string | undefined,
    hostName: string | undefined,
    newName: string | undefined
  ): Promise<{ hostId?: string; hostName?: string | null }> {
    if (userRole !== Role.ADMIN) return {};
    const leaderId = hostUserId?.trim();
    if (!leaderId) {
      return hostName === undefined
        ? {}
        : { hostName: hostName.trim() || null };
    }
    if (leaderId !== club.hostId) {
      await this.clubInput.ensureUserExists(leaderId);
      const clash = await this.prisma.club.findUnique({
        where: {
          hostId_name: { hostId: leaderId, name: newName || club.name },
        },
        select: { id: true },
      });
      if (clash && clash.id !== club.id) {
        throw new ConflictException('A club with this name already exists');
      }
    }
    await this.prisma.clubMember.upsert({
      where: { clubId_userId: { clubId: club.id, userId: leaderId } },
      create: {
        clubId: club.id,
        userId: leaderId,
        role: MemberRole.ADMIN,
        status: MemberStatus.ACTIVE,
      },
      update: { role: MemberRole.ADMIN, status: MemberStatus.ACTIVE },
    });
    return { hostId: leaderId, hostName: null };
  }

  private notifyNewLeader(
    before: { hostId: string },
    after: { id: string; name: string; hostId: string },
    actorId: string
  ) {
    if (after.hostId === before.hostId) return;
    void this.changeNotifier.leaderAssigned(after, after.hostId, actorId);
  }

  /**
   * Picks the newsfeed post for a club edit: a new logo / cover photo gets its
   * own post, and the generic "club updated" post is only kept when something
   * other than the media changed.
   */
  private async postClubUpdateActivity(
    previous: { logo: string | null; image: string | null },
    updated: Parameters<ActivityFeedService['postClubCoverPhotoUpdated']>[0],
    dto: UpdateClubDto,
    actorId: string
  ): Promise<void> {
    const isLogoChanged =
      dto.logo !== undefined && (dto.logo || null) !== previous.logo;
    const isCoverChanged =
      dto.image !== undefined && (dto.image || null) !== previous.image;

    if (isLogoChanged && updated.logo) {
      await this.activityFeedService.postClubAvatarUpdated(updated, actorId);
    }
    if (isCoverChanged && updated.image) {
      await this.activityFeedService.postClubCoverPhotoUpdated(
        updated,
        actorId
      );
    }

    const mediaKeys = new Set([
      'logo',
      'logoPublicId',
      'image',
      'imagePublicId',
      'images',
      'imagePublicIds',
    ]);
    const hasOtherChanges = Object.entries(dto).some(
      ([key, value]) => value !== undefined && !mediaKeys.has(key)
    );
    if (hasOtherChanges || (!isLogoChanged && !isCoverChanged)) {
      await this.activityFeedService.postClubUpdated(updated, actorId);
    }
  }
}
