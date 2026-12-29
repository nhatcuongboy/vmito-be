import { BadRequestException } from '@nestjs/common';
import {
  CategoryFormat,
  CategoryRegistrationMode,
  CategoryType,
  MatchFormat,
} from '@prisma/client';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { DOUBLES_TYPES } from './scoring/match-rules';

export interface CategoryUpdateData {
  name?: string;
  type?: CategoryType;
  registrationMode?: CategoryRegistrationMode;
  teamSize?: number;
  hasGroupStage?: boolean;
  averageMatchDuration?: number;
  groupCount?: number;
  winnersPerGroup?: number;
  playersPerGroup?: number;
  matchFormat?: MatchFormat;
  format?: CategoryFormat;
  formatConfig?: object;
  eliminationMatchFormat?: MatchFormat;
  thirdPlaceMatch?: boolean;
  pointsToWin?: number;
  winByTwo?: boolean;
  pointCap?: number | null;
  knockoutPointsToWin?: number | null;
  knockoutWinByTwo?: boolean | null;
  knockoutPointCap?: number | null;
  finalPointsToWin?: number | null;
  finalWinByTwo?: boolean | null;
  finalPointCap?: number | null;
  registrationEnabled?: boolean;
  maxRegistrations?: number | null;
  allowSoloRegistration?: boolean;
}

export const registrationConfigForType = (
  type: CategoryType,
  mode?: string,
  teamSize?: number
) => {
  if (type === 'MENS_SINGLE' || type === 'WOMENS_SINGLE') {
    return { registrationMode: 'INDIVIDUAL' as const, teamSize: 1 };
  }
  if (DOUBLES_TYPES.includes(type)) {
    return { registrationMode: 'TEAM' as const, teamSize: 2 };
  }
  const registrationMode = (mode ?? 'TEAM') as CategoryRegistrationMode;
  return {
    registrationMode,
    teamSize:
      registrationMode === 'INDIVIDUAL' ? 1 : Math.max(2, teamSize ?? 2),
  };
};

/**
 * Validate and map the UpdateCategoryDto fields that need no lookup (format,
 * group sizing, scoring overrides, registration window) onto the update
 * payload. `name` and the registration mode / team size change are handled by
 * CategoriesService.update before this runs, so validation order is unchanged.
 */
export function buildCategoryUpdateData(
  dto: UpdateCategoryDto
): CategoryUpdateData {
  const updateData: CategoryUpdateData = {};

  if (dto.hasGroupStage !== undefined)
    updateData.hasGroupStage = dto.hasGroupStage;
  if (dto.averageMatchDuration !== undefined) {
    if (dto.averageMatchDuration < 0)
      throw new BadRequestException(
        'Average match duration must be non-negative'
      );
    updateData.averageMatchDuration = dto.averageMatchDuration;
  }
  if (dto.groupCount !== undefined) {
    if (dto.groupCount < 0)
      throw new BadRequestException('Group count must be non-negative');
    updateData.groupCount = dto.groupCount;
  }
  if (dto.winnersPerGroup !== undefined) {
    if (dto.winnersPerGroup < 0)
      throw new BadRequestException('Winners per group must be non-negative');
    updateData.winnersPerGroup = dto.winnersPerGroup;
  }
  if (dto.playersPerGroup !== undefined) {
    if (dto.playersPerGroup < 0)
      throw new BadRequestException('Players per group must be non-negative');
    updateData.playersPerGroup = dto.playersPerGroup;
  }
  if (dto.matchFormat !== undefined) {
    updateData.matchFormat = dto.matchFormat as MatchFormat;
  }
  if (dto.format !== undefined) {
    updateData.format = dto.format as CategoryFormat;
    // Auto-derive hasGroupStage from format
    updateData.hasGroupStage = dto.format !== 'SINGLE_ELIMINATION';
  }
  if (dto.formatConfig !== undefined) {
    updateData.formatConfig = dto.formatConfig;
  }
  if (dto.eliminationMatchFormat !== undefined) {
    updateData.eliminationMatchFormat =
      dto.eliminationMatchFormat as MatchFormat;
  }
  if (dto.thirdPlaceMatch !== undefined) {
    updateData.thirdPlaceMatch = dto.thirdPlaceMatch;
  }
  if (dto.pointsToWin !== undefined) {
    if (dto.pointsToWin < 1) {
      throw new BadRequestException('pointsToWin must be at least 1');
    }
    updateData.pointsToWin = dto.pointsToWin;
  }
  if (dto.winByTwo !== undefined) {
    updateData.winByTwo = dto.winByTwo;
  }
  if (dto.pointCap !== undefined) {
    if (dto.pointCap !== null && dto.pointCap < 1) {
      throw new BadRequestException('pointCap must be at least 1 or null');
    }
    updateData.pointCap = dto.pointCap;
  }
  if (dto.knockoutPointsToWin !== undefined) {
    if (dto.knockoutPointsToWin !== null && dto.knockoutPointsToWin < 1) {
      throw new BadRequestException(
        'knockoutPointsToWin must be at least 1 or null'
      );
    }
    updateData.knockoutPointsToWin = dto.knockoutPointsToWin;
  }
  if (dto.knockoutWinByTwo !== undefined) {
    updateData.knockoutWinByTwo = dto.knockoutWinByTwo;
  }
  if (dto.knockoutPointCap !== undefined) {
    if (dto.knockoutPointCap !== null && dto.knockoutPointCap < 1) {
      throw new BadRequestException(
        'knockoutPointCap must be at least 1 or null'
      );
    }
    updateData.knockoutPointCap = dto.knockoutPointCap;
  }
  if (dto.finalPointsToWin !== undefined) {
    if (dto.finalPointsToWin !== null && dto.finalPointsToWin < 1) {
      throw new BadRequestException(
        'finalPointsToWin must be at least 1 or null'
      );
    }
    updateData.finalPointsToWin = dto.finalPointsToWin;
  }
  if (dto.finalWinByTwo !== undefined) {
    updateData.finalWinByTwo = dto.finalWinByTwo;
  }
  if (dto.finalPointCap !== undefined) {
    if (dto.finalPointCap !== null && dto.finalPointCap < 1) {
      throw new BadRequestException('finalPointCap must be at least 1 or null');
    }
    updateData.finalPointCap = dto.finalPointCap;
  }
  if (dto.registrationEnabled !== undefined) {
    updateData.registrationEnabled = dto.registrationEnabled;
  }
  if (dto.maxRegistrations !== undefined) {
    updateData.maxRegistrations = dto.maxRegistrations;
  }
  if (dto.allowSoloRegistration !== undefined) {
    updateData.allowSoloRegistration = dto.allowSoloRegistration;
  }

  return updateData;
}
