import { Injectable } from '@nestjs/common';
import { VenueCourtCalendarService } from './services/venue-court-calendar.service';
import { VenueCourtSetupService } from './services/venue-court-setup.service';
import { VenueCourtScheduleService } from './services/venue-court-schedule.service';
import { VenueCourtHoldsService } from './services/venue-court-holds.service';
import { COURT_SLOT_MINUTES } from './court-slot.constant';

export { subtractRanges } from './court-ranges.util';

@Injectable()
export class VenueCourtsService {
  static readonly SLOT_MINUTES = COURT_SLOT_MINUTES;

  constructor(
    private readonly calendar: VenueCourtCalendarService,
    private readonly setup: VenueCourtSetupService,
    private readonly schedule: VenueCourtScheduleService,
    private readonly holds: VenueCourtHoldsService
  ) {}

  listCourts(...args: Parameters<VenueCourtSetupService['listCourts']>) {
    return this.setup.listCourts(...args);
  }

  createCourt(...args: Parameters<VenueCourtSetupService['createCourt']>) {
    return this.setup.createCourt(...args);
  }

  updateCourt(...args: Parameters<VenueCourtSetupService['updateCourt']>) {
    return this.setup.updateCourt(...args);
  }

  removeCourt(...args: Parameters<VenueCourtSetupService['removeCourt']>) {
    return this.setup.removeCourt(...args);
  }

  getOperatingPeriods(
    ...args: Parameters<VenueCourtSetupService['getOperatingPeriods']>
  ) {
    return this.setup.getOperatingPeriods(...args);
  }

  replaceOperatingPeriods(
    ...args: Parameters<VenueCourtSetupService['replaceOperatingPeriods']>
  ) {
    return this.setup.replaceOperatingPeriods(...args);
  }

  listBlocks(...args: Parameters<VenueCourtSetupService['listBlocks']>) {
    return this.setup.listBlocks(...args);
  }

  createBlock(...args: Parameters<VenueCourtSetupService['createBlock']>) {
    return this.setup.createBlock(...args);
  }

  removeBlock(...args: Parameters<VenueCourtSetupService['removeBlock']>) {
    return this.setup.removeBlock(...args);
  }

  publicSchedule(
    ...args: Parameters<VenueCourtScheduleService['publicSchedule']>
  ) {
    return this.schedule.publicSchedule(...args);
  }

  managerSchedule(
    ...args: Parameters<VenueCourtScheduleService['managerSchedule']>
  ) {
    return this.schedule.managerSchedule(...args);
  }

  holdForQuote(...args: Parameters<VenueCourtHoldsService['holdForQuote']>) {
    return this.holds.holdForQuote(...args);
  }

  allocateRequest(
    ...args: Parameters<VenueCourtHoldsService['allocateRequest']>
  ) {
    return this.holds.allocateRequest(...args);
  }

  releaseRequesterQuoteHolds(
    ...args: Parameters<VenueCourtHoldsService['releaseRequesterQuoteHolds']>
  ) {
    return this.holds.releaseRequesterQuoteHolds(...args);
  }

  holdForRequest(
    ...args: Parameters<VenueCourtHoldsService['holdForRequest']>
  ) {
    return this.holds.holdForRequest(...args);
  }

  holdForReschedule(
    ...args: Parameters<VenueCourtHoldsService['holdForReschedule']>
  ) {
    return this.holds.holdForReschedule(...args);
  }

  areCourtsFree(...args: Parameters<VenueCourtHoldsService['areCourtsFree']>) {
    return this.holds.areCourtsFree(...args);
  }

  releaseRequestHolds(
    ...args: Parameters<VenueCourtHoldsService['releaseRequestHolds']>
  ) {
    return this.holds.releaseRequestHolds(...args);
  }

  releaseRequestAllocations(
    ...args: Parameters<VenueCourtHoldsService['releaseRequestAllocations']>
  ) {
    return this.holds.releaseRequestAllocations(...args);
  }

  releaseExpiredHolds(
    ...args: Parameters<VenueCourtHoldsService['releaseExpiredHolds']>
  ) {
    return this.holds.releaseExpiredHolds(...args);
  }

  validateVisualSelection(
    ...args: Parameters<VenueCourtHoldsService['validateVisualSelection']>
  ) {
    return this.holds.validateVisualSelection(...args);
  }

  lockVenueDay(...args: Parameters<VenueCourtCalendarService['lockVenueDay']>) {
    return this.calendar.lockVenueDay(...args);
  }

  toUtc(...args: Parameters<VenueCourtCalendarService['toUtc']>) {
    return this.calendar.toUtc(...args);
  }
}
