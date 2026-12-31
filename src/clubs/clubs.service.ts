import { Injectable } from '@nestjs/common';
import { ClubCreateService } from './services/club-create.service';
import { ClubUpdateService } from './services/club-update.service';
import { ClubDeleteService } from './services/club-delete.service';
import { ClubInvitesService } from './services/club-invites.service';
import { ClubDiscoveryService } from './services/club-discovery.service';
import { ClubReadService } from './services/club-read.service';
import { ClubUserService } from './services/club-user.service';
import { ClubJoinRequestsService } from './services/club-join-requests.service';
import { ClubMembersService } from './services/club-members.service';
import { ClubFeesService } from './services/club-fees.service';
import { ClubAnnouncementsService } from './services/club-announcements.service';
import { ClubModerationService } from './services/club-moderation.service';
import { ClubMemberBadgesService } from './services/club-member-badges.service';
import { ClubBadgeAwardsService } from './services/club-badge-awards.service';

/**
 * Facade for club use cases: every method is delegated to a focused service
 * under `./services/`, so callers keep one entry point and an unchanged API.
 */
@Injectable()
export class ClubsService {
  constructor(
    private readonly creation: ClubCreateService,
    private readonly updates: ClubUpdateService,
    private readonly deletion: ClubDeleteService,
    private readonly invites: ClubInvitesService,
    private readonly discovery: ClubDiscoveryService,
    private readonly reads: ClubReadService,
    private readonly userClubs: ClubUserService,
    private readonly joinRequests: ClubJoinRequestsService,
    private readonly members: ClubMembersService,
    private readonly fees: ClubFeesService,
    private readonly announcements: ClubAnnouncementsService,
    private readonly moderation: ClubModerationService,
    private readonly memberBadges: ClubMemberBadgesService,
    private readonly badgeAwards: ClubBadgeAwardsService
  ) {}

  // ---- ClubCreateService
  createClub(...args: Parameters<ClubCreateService['createClub']>) {
    return this.creation.createClub(...args);
  }

  // ---- ClubUpdateService
  updateClub(...args: Parameters<ClubUpdateService['updateClub']>) {
    return this.updates.updateClub(...args);
  }

  // ---- ClubDeleteService
  deleteClub(...args: Parameters<ClubDeleteService['deleteClub']>) {
    return this.deletion.deleteClub(...args);
  }

  // ---- ClubInvitesService
  getClubInvite(...args: Parameters<ClubInvitesService['getClubInvite']>) {
    return this.invites.getClubInvite(...args);
  }

  resetClubInvite(...args: Parameters<ClubInvitesService['resetClubInvite']>) {
    return this.invites.resetClubInvite(...args);
  }

  disableClubInvite(
    ...args: Parameters<ClubInvitesService['disableClubInvite']>
  ) {
    return this.invites.disableClubInvite(...args);
  }

  // ---- ClubDiscoveryService
  browsePublicClubs(
    ...args: Parameters<ClubDiscoveryService['browsePublicClubs']>
  ) {
    return this.discovery.browsePublicClubs(...args);
  }

  // ---- ClubReadService
  getClubDetails(...args: Parameters<ClubReadService['getClubDetails']>) {
    return this.reads.getClubDetails(...args);
  }

  getClubMembersPaginated(
    ...args: Parameters<ClubReadService['getClubMembersPaginated']>
  ) {
    return this.reads.getClubMembersPaginated(...args);
  }

  getClubs(...args: Parameters<ClubReadService['getClubs']>) {
    return this.reads.getClubs(...args);
  }

  getClub(...args: Parameters<ClubReadService['getClub']>) {
    return this.reads.getClub(...args);
  }

  // ---- ClubUserService
  getUserClubs(...args: Parameters<ClubUserService['getUserClubs']>) {
    return this.userClubs.getUserClubs(...args);
  }

  getUserJoinRequests(
    ...args: Parameters<ClubUserService['getUserJoinRequests']>
  ) {
    return this.userClubs.getUserJoinRequests(...args);
  }

  getUserClubsForHost(
    ...args: Parameters<ClubUserService['getUserClubsForHost']>
  ) {
    return this.userClubs.getUserClubsForHost(...args);
  }

  isUserInClub(...args: Parameters<ClubUserService['isUserInClub']>) {
    return this.userClubs.isUserInClub(...args);
  }

  // ---- ClubJoinRequestsService
  requestToJoinClub(
    ...args: Parameters<ClubJoinRequestsService['requestToJoinClub']>
  ) {
    return this.joinRequests.requestToJoinClub(...args);
  }

  cancelJoinRequest(
    ...args: Parameters<ClubJoinRequestsService['cancelJoinRequest']>
  ) {
    return this.joinRequests.cancelJoinRequest(...args);
  }

  getAllPendingJoinRequests(
    ...args: Parameters<ClubJoinRequestsService['getAllPendingJoinRequests']>
  ) {
    return this.joinRequests.getAllPendingJoinRequests(...args);
  }

  getManagedJoinRequests(
    ...args: Parameters<ClubJoinRequestsService['getManagedJoinRequests']>
  ) {
    return this.joinRequests.getManagedJoinRequests(...args);
  }

  getJoinRequests(
    ...args: Parameters<ClubJoinRequestsService['getJoinRequests']>
  ) {
    return this.joinRequests.getJoinRequests(...args);
  }

  getJoinRequestById(
    ...args: Parameters<ClubJoinRequestsService['getJoinRequestById']>
  ) {
    return this.joinRequests.getJoinRequestById(...args);
  }

  approveJoinRequest(
    ...args: Parameters<ClubJoinRequestsService['approveJoinRequest']>
  ) {
    return this.joinRequests.approveJoinRequest(...args);
  }

  rejectJoinRequest(
    ...args: Parameters<ClubJoinRequestsService['rejectJoinRequest']>
  ) {
    return this.joinRequests.rejectJoinRequest(...args);
  }

  // ---- ClubMembersService
  leaveClub(...args: Parameters<ClubMembersService['leaveClub']>) {
    return this.members.leaveClub(...args);
  }

  getActiveMembers(clubId: string) {
    return this.memberBadges.getActiveMembers(clubId);
  }

  getHeroBadges(clubId: string) {
    return this.memberBadges.getHeroBadges(clubId);
  }

  /** Fire-and-forget after a session is FINISHED; never throws. */
  awardActivityBadges(sessionId: string) {
    return this.badgeAwards.awardForSession(sessionId);
  }

  getClubMembers(...args: Parameters<ClubMembersService['getClubMembers']>) {
    return this.members.getClubMembers(...args);
  }

  addMemberToClub(...args: Parameters<ClubMembersService['addMemberToClub']>) {
    return this.members.addMemberToClub(...args);
  }

  removeMemberFromClub(
    ...args: Parameters<ClubMembersService['removeMemberFromClub']>
  ) {
    return this.members.removeMemberFromClub(...args);
  }

  updateMemberRole(
    ...args: Parameters<ClubMembersService['updateMemberRole']>
  ) {
    return this.members.updateMemberRole(...args);
  }

  searchUsersForClub(
    ...args: Parameters<ClubMembersService['searchUsersForClub']>
  ) {
    return this.members.searchUsersForClub(...args);
  }

  // ---- ClubFeesService
  getClubFees(...args: Parameters<ClubFeesService['getClubFees']>) {
    return this.fees.getClubFees(...args);
  }

  getClubCurrentFees(
    ...args: Parameters<ClubFeesService['getClubCurrentFees']>
  ) {
    return this.fees.getClubCurrentFees(...args);
  }

  getClubFeeForMonth(
    ...args: Parameters<ClubFeesService['getClubFeeForMonth']>
  ) {
    return this.fees.getClubFeeForMonth(...args);
  }

  upsertClubFee(...args: Parameters<ClubFeesService['upsertClubFee']>) {
    return this.fees.upsertClubFee(...args);
  }

  deleteClubFee(...args: Parameters<ClubFeesService['deleteClubFee']>) {
    return this.fees.deleteClubFee(...args);
  }

  getClubMonthlyMembers(
    ...args: Parameters<ClubFeesService['getClubMonthlyMembers']>
  ) {
    return this.fees.getClubMonthlyMembers(...args);
  }

  upsertClubMonthlyMember(
    ...args: Parameters<ClubFeesService['upsertClubMonthlyMember']>
  ) {
    return this.fees.upsertClubMonthlyMember(...args);
  }

  deleteClubMonthlyMember(
    ...args: Parameters<ClubFeesService['deleteClubMonthlyMember']>
  ) {
    return this.fees.deleteClubMonthlyMember(...args);
  }

  isMonthlyMember(...args: Parameters<ClubFeesService['isMonthlyMember']>) {
    return this.fees.isMonthlyMember(...args);
  }

  getPerSessionFee(...args: Parameters<ClubFeesService['getPerSessionFee']>) {
    return this.fees.getPerSessionFee(...args);
  }

  recordAttendance(...args: Parameters<ClubFeesService['recordAttendance']>) {
    return this.fees.recordAttendance(...args);
  }

  // ---- ClubAnnouncementsService
  getClubAnnouncements(
    ...args: Parameters<ClubAnnouncementsService['getClubAnnouncements']>
  ) {
    return this.announcements.getClubAnnouncements(...args);
  }

  createAnnouncement(
    ...args: Parameters<ClubAnnouncementsService['createAnnouncement']>
  ) {
    return this.announcements.createAnnouncement(...args);
  }

  updateAnnouncement(
    ...args: Parameters<ClubAnnouncementsService['updateAnnouncement']>
  ) {
    return this.announcements.updateAnnouncement(...args);
  }

  deleteAnnouncement(
    ...args: Parameters<ClubAnnouncementsService['deleteAnnouncement']>
  ) {
    return this.announcements.deleteAnnouncement(...args);
  }

  // ---- ClubModerationService
  getPendingClubs(
    ...args: Parameters<ClubModerationService['getPendingClubs']>
  ) {
    return this.moderation.getPendingClubs(...args);
  }

  approveClub(...args: Parameters<ClubModerationService['approveClub']>) {
    return this.moderation.approveClub(...args);
  }

  rejectClub(...args: Parameters<ClubModerationService['rejectClub']>) {
    return this.moderation.rejectClub(...args);
  }

  updateActivityBadges(
    ...args: Parameters<ClubModerationService['updateActivityBadges']>
  ) {
    return this.moderation.updateActivityBadges(...args);
  }

  updateClubOperationalStatus(
    ...args: Parameters<ClubModerationService['updateClubOperationalStatus']>
  ) {
    return this.moderation.updateClubOperationalStatus(...args);
  }
}
