import { Injectable } from '@nestjs/common';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { PrismaService } from '../prisma/prisma.service';
import { SeasonalThemeStatusDto } from './dto/seasonal-theme-status.dto';
import {
  SEASONAL_THEME_FLAG_KEYS,
  SeasonalTheme,
} from './seasonal-themes.constants';

interface Actor {
  userId: string;
  email?: string;
  name?: string;
}

/** Admin switches for the app's seasonal decorations. */
@Injectable()
export class SeasonalThemesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService
  ) {}

  /** Every known theme, including one whose flag row does not exist yet. */
  async list(): Promise<SeasonalThemeStatusDto[]> {
    const flags = await this.prisma.featureFlag.findMany({
      where: { key: { in: Object.values(SEASONAL_THEME_FLAG_KEYS) } },
      select: { key: true, enabled: true },
    });
    const enabledByKey = new Map(flags.map((f) => [f.key, f.enabled]));
    return Object.values(SeasonalTheme).map((theme) => ({
      theme,
      enabled: enabledByKey.get(SEASONAL_THEME_FLAG_KEYS[theme]) ?? false,
    }));
  }

  /**
   * Turns one theme on or off. At most one is on at a time: the decorations
   * share the same spot in the app, and older app versions only know the
   * Christmas flag, so leaving it on would keep them in the wrong season.
   */
  async setEnabled(
    theme: SeasonalTheme,
    enabled: boolean,
    actor: Actor
  ): Promise<SeasonalThemeStatusDto[]> {
    const key = SEASONAL_THEME_FLAG_KEYS[theme];
    const otherKeys = Object.values(SEASONAL_THEME_FLAG_KEYS).filter(
      (k) => k !== key
    );

    await this.prisma.$transaction(async (tx) => {
      if (enabled) {
        await tx.featureFlag.updateMany({
          where: { key: { in: otherKeys }, enabled: true },
          data: { enabled: false },
        });
      }
      await tx.featureFlag.upsert({
        where: { key },
        create: { key, enabled },
        update: { enabled },
      });
    });

    void this.auditLogs.create({
      action: 'UPDATE',
      entity: 'FeatureFlag',
      entityId: key,
      userId: actor.userId,
      userEmail: actor.email,
      userName: actor.name,
      details: { theme, enabled },
    });
    return this.list();
  }
}
