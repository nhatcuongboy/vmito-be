import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ClassStatus, NotificationType } from '@prisma/client';
import {
  getVietnamTodayDate,
  VN_TIME_ZONE,
} from '../common/utils/vn-time.utils';
import { storedPushText } from '../notifications/push-localization';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * How far back a run looks, so a few missed days are caught up without
 * messaging hosts about classes that ended long ago.
 */
const LOOKBACK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class ClassRemindersScheduler {
  private readonly logger = new Logger(ClassRemindersScheduler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  /**
   * Browse hides a published class once its end date has passed. Tell the
   * host, who can extend it or close it. Sent once per end date: extending
   * the class earns a new reminder when the new date passes.
   */
  @Cron('0 9 * * *', { timeZone: VN_TIME_ZONE })
  async notifyEndedClasses() {
    const today = getVietnamTodayDate();
    const classes = await this.prisma.class.findMany({
      where: {
        status: ClassStatus.PUBLISHED,
        endDate: {
          gte: new Date(today.getTime() - LOOKBACK_DAYS * DAY_MS),
          lt: today,
        },
      },
      select: { id: true, slug: true, name: true, hostId: true, endDate: true },
    });

    for (const item of classes) {
      try {
        const data = {
          action: 'class_ended',
          classId: item.id,
          classSlug: item.slug,
          className: item.name,
          // Installed apps without a CLASS type still follow `route`.
          route: `/classes/${item.slug}`,
        };
        const { title, message } = storedPushText(data);
        const endDay = item.endDate!.toISOString().slice(0, 10);
        await this.notifications.createForUser(
          item.hostId,
          NotificationType.CLASS,
          title,
          message,
          data,
          {
            dedupeKey: `class:${item.id}:ended:${endDay}`,
            conflictMode: 'ONCE',
          }
        );
      } catch (error) {
        this.logger.warn(
          `Failed to notify host about ended class ${item.id}: ${String(error)}`
        );
      }
    }
  }
}
