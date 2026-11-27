import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateAnnouncementDto, UpdateAnnouncementDto } from '../dto';
import {
  MemberStatus,
  ClubStatus,
  Role,
  NotificationType,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { ClubAccessService } from './club-access.service';

/** Club announcements. */
@Injectable()
export class ClubAnnouncementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly clubAccess: ClubAccessService
  ) {}

  async getClubAnnouncements(clubId: string) {
    const club = await this.prisma.club.findUnique({
      where: { id: clubId },
      select: { status: true, isPublic: true },
    });

    if (!club || club.status === ClubStatus.PENDING || !club.isPublic) {
      throw new NotFoundException('Club not found');
    }

    return this.prisma.clubAnnouncement.findMany({
      where: { clubId },
      // Postgres sorts NULLs first on DESC, which put every unpinned
      // announcement above the pinned ones.
      orderBy: [
        { pinnedUntil: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
      },
    });
  }

  async createAnnouncement(
    clubId: string,
    userId: string,
    dto: CreateAnnouncementDto,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);

    const announcement = await this.prisma.clubAnnouncement.create({
      data: {
        clubId,
        authorId: userId,
        title: dto.title,
        content: dto.content,
        pinnedUntil: dto.pinnedUntil,
      },
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
      },
    });

    const members = await this.prisma.clubMember.findMany({
      where: {
        clubId,
        status: MemberStatus.ACTIVE,
        userId: { not: userId },
      },
      select: { userId: true },
    });

    await this.notificationsService.createManyForUsers(
      members.map((member) => member.userId),
      NotificationType.CLUB,
      announcement.title,
      announcement.content,
      { clubId, announcementId: announcement.id },
      {
        dedupeKey: (recipientId) =>
          `club-announcement:${announcement.id}:user:${recipientId}`,
      }
    );

    return announcement;
  }

  async updateAnnouncement(
    clubId: string,
    announcementId: string,
    userId: string,
    dto: UpdateAnnouncementDto,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);

    const announcement = await this.prisma.clubAnnouncement.findFirst({
      where: { id: announcementId, clubId },
    });

    if (!announcement) {
      throw new NotFoundException('Announcement not found');
    }

    return this.prisma.clubAnnouncement.update({
      where: { id: announcementId },
      data: dto,
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
      },
    });
  }

  async deleteAnnouncement(
    clubId: string,
    announcementId: string,
    userId: string,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);

    const announcement = await this.prisma.clubAnnouncement.findFirst({
      where: { id: announcementId, clubId },
    });

    if (!announcement) {
      throw new NotFoundException('Announcement not found');
    }

    await this.prisma.clubAnnouncement.delete({
      where: { id: announcementId },
    });

    return { success: true };
  }
}
