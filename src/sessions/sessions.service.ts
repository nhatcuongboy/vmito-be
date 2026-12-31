import { Injectable } from '@nestjs/common';
import { SessionDetailService } from './services/session-detail.service';
import { SessionCreateService } from './services/session-create.service';
import { SessionUpdateService } from './services/session-update.service';
import { SessionDeleteService } from './services/session-delete.service';
import { SessionBulkEditService } from './services/session-bulk-edit.service';
import { SessionListingService } from './services/session-listing.service';
import { SessionDiscoveryService } from './services/session-discovery.service';
import { SessionSuggestionsService } from './services/session-suggestions.service';
import { SessionRecommendationsService } from './services/session-recommendations.service';
import { SessionLifecycleService } from './services/session-lifecycle.service';
import { SessionLiveService } from './services/session-live.service';
import { SessionQueueService } from './services/session-queue.service';
import { SessionMediaService } from './services/session-media.service';
import { SessionBulkService } from './services/session-bulk.service';
import { CrawledSessionService } from './services/crawled-session.service';

/**
 * Facade for session use cases: every method is delegated to a focused service
 * under `./services/`, so callers (controller, scheduler, webhooks) keep one
 * entry point and an unchanged API.
 */
@Injectable()
export class SessionsService {
  constructor(
    private readonly detail: SessionDetailService,
    private readonly creation: SessionCreateService,
    private readonly updates: SessionUpdateService,
    private readonly deletion: SessionDeleteService,
    private readonly bulkEdits: SessionBulkEditService,
    private readonly listing: SessionListingService,
    private readonly discovery: SessionDiscoveryService,
    private readonly suggestions: SessionSuggestionsService,
    private readonly recommendations: SessionRecommendationsService,
    private readonly lifecycle: SessionLifecycleService,
    private readonly live: SessionLiveService,
    private readonly queue: SessionQueueService,
    private readonly media: SessionMediaService,
    private readonly bulk: SessionBulkService,
    private readonly crawled: CrawledSessionService
  ) {}

  // ---- SessionDetailService / SessionCreateService / SessionUpdateService
  findOne(...args: Parameters<SessionDetailService['findOne']>) {
    return this.detail.findOne(...args);
  }

  create(...args: Parameters<SessionCreateService['create']>) {
    return this.creation.create(...args);
  }

  update(...args: Parameters<SessionUpdateService['update']>) {
    return this.updates.update(...args);
  }

  // ---- SessionDeleteService / SessionBulkEditService
  remove(...args: Parameters<SessionDeleteService['remove']>) {
    return this.deletion.remove(...args);
  }

  bulkDelete(...args: Parameters<SessionDeleteService['bulkDelete']>) {
    return this.deletion.bulkDelete(...args);
  }

  bulkUpdate(...args: Parameters<SessionBulkEditService['bulkUpdate']>) {
    return this.bulkEdits.bulkUpdate(...args);
  }

  bulkCancel(...args: Parameters<SessionBulkEditService['bulkCancel']>) {
    return this.bulkEdits.bulkCancel(...args);
  }

  // ---- SessionListingService / SessionDiscoveryService
  findAll(...args: Parameters<SessionListingService['findAll']>) {
    return this.listing.findAll(...args);
  }

  getPublicSessions(
    ...args: Parameters<SessionListingService['getPublicSessions']>
  ) {
    return this.listing.getPublicSessions(...args);
  }

  findAvailable(...args: Parameters<SessionDiscoveryService['findAvailable']>) {
    return this.discovery.findAvailable(...args);
  }

  // ---- SessionSuggestionsService
  getSuggestions(
    ...args: Parameters<SessionSuggestionsService['getSuggestions']>
  ) {
    return this.suggestions.getSuggestions(...args);
  }

  // ---- SessionRecommendationsService
  getSessionRecommendations(
    ...args: Parameters<
      SessionRecommendationsService['getSessionRecommendations']
    >
  ) {
    return this.recommendations.getSessionRecommendations(...args);
  }

  // ---- SessionLifecycleService
  updateBulkStatus(
    ...args: Parameters<SessionLifecycleService['updateBulkStatus']>
  ) {
    return this.lifecycle.updateBulkStatus(...args);
  }

  updateStatus(...args: Parameters<SessionLifecycleService['updateStatus']>) {
    return this.lifecycle.updateStatus(...args);
  }

  cancel(...args: Parameters<SessionLifecycleService['cancel']>) {
    return this.lifecycle.cancel(...args);
  }

  autoStart(...args: Parameters<SessionLifecycleService['autoStart']>) {
    return this.lifecycle.autoStart(...args);
  }

  start(...args: Parameters<SessionLifecycleService['start']>) {
    return this.lifecycle.start(...args);
  }

  end(...args: Parameters<SessionLifecycleService['end']>) {
    return this.lifecycle.end(...args);
  }

  // ---- SessionLiveService
  getStatus(...args: Parameters<SessionLiveService['getStatus']>) {
    return this.live.getStatus(...args);
  }

  getPlayers(...args: Parameters<SessionLiveService['getPlayers']>) {
    return this.live.getPlayers(...args);
  }

  getCourts(...args: Parameters<SessionLiveService['getCourts']>) {
    return this.live.getCourts(...args);
  }

  getMatches(...args: Parameters<SessionLiveService['getMatches']>) {
    return this.live.getMatches(...args);
  }

  // ---- SessionQueueService
  autoAssign(...args: Parameters<SessionQueueService['autoAssign']>) {
    return this.queue.autoAssign(...args);
  }

  getWaitingQueue(...args: Parameters<SessionQueueService['getWaitingQueue']>) {
    return this.queue.getWaitingQueue(...args);
  }

  updateWaitTimes(...args: Parameters<SessionQueueService['updateWaitTimes']>) {
    return this.queue.updateWaitTimes(...args);
  }

  getWaitTimeStats(
    ...args: Parameters<SessionQueueService['getWaitTimeStats']>
  ) {
    return this.queue.getWaitTimeStats(...args);
  }

  // ---- SessionMediaService
  uploadCoverPhoto(
    ...args: Parameters<SessionMediaService['uploadCoverPhoto']>
  ) {
    return this.media.uploadCoverPhoto(...args);
  }

  deleteCoverPhoto(
    ...args: Parameters<SessionMediaService['deleteCoverPhoto']>
  ) {
    return this.media.deleteCoverPhoto(...args);
  }

  updateSessionImages(
    ...args: Parameters<SessionMediaService['updateSessionImages']>
  ) {
    return this.media.updateSessionImages(...args);
  }

  updateSessionBanner(
    ...args: Parameters<SessionMediaService['updateSessionBanner']>
  ) {
    return this.media.updateSessionBanner(...args);
  }

  // ---- SessionBulkService
  cloneSession(...args: Parameters<SessionBulkService['cloneSession']>) {
    return this.bulk.cloneSession(...args);
  }

  createBulkSessions(
    ...args: Parameters<SessionBulkService['createBulkSessions']>
  ) {
    return this.bulk.createBulkSessions(...args);
  }

  // ---- CrawledSessionService
  createCrawledSession(
    ...args: Parameters<CrawledSessionService['createCrawledSession']>
  ) {
    return this.crawled.createCrawledSession(...args);
  }
}
