import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateCourtDto } from './dto/update-court.dto';
import { CourtSelectionService } from './services/court-selection.service';
import { CourtPreSelectionService } from './services/court-pre-selection.service';
import { CourtMatchService } from './services/court-match.service';
import { CourtSuggestionsService } from './services/court-suggestions.service';

export type { PreSelectedPlayerInfo } from './court.types';

@Injectable()
export class CourtsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly selection: CourtSelectionService,
    private readonly preSelection: CourtPreSelectionService,
    private readonly matches: CourtMatchService,
    private readonly suggestions: CourtSuggestionsService
  ) {}

  async findOne(id: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        currentPlayers: {
          select: {
            id: true,
            playerNumber: true,
            name: true,
            gender: true,
            level: true,
            levelDescription: true,
            status: true,
            courtPosition: true,
          },
        },
        currentMatch: {
          select: {
            id: true,
            startTime: true,
            status: true,
          },
        },
        session: {
          select: {
            id: true,
            name: true,
            status: true,
          },
        },
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    return court;
  }

  async update(id: string, updateCourtDto: UpdateCourtDto) {
    const existingCourt = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: {
          select: {
            status: true,
          },
        },
      },
    });

    if (!existingCourt) {
      throw new NotFoundException('Court not found');
    }

    // Prevent updating if session is in progress or finished
    if (existingCourt.session.status !== 'PREPARING') {
      throw new BadRequestException(
        'Cannot update court configuration when session has started or finished'
      );
    }

    const updatedCourt = await this.prisma.court.update({
      where: { id },
      data: {
        courtName: updateCourtDto.courtName ?? undefined,
        direction: updateCourtDto.direction ?? undefined,
      },
      include: {
        currentPlayers: {
          select: {
            id: true,
            playerNumber: true,
            name: true,
            gender: true,
            level: true,
            levelDescription: true,
            status: true,
            courtPosition: true,
          },
        },
        currentMatch: {
          select: {
            id: true,
            startTime: true,
            status: true,
          },
        },
      },
    });

    return updatedCourt;
  }

  selectPlayers(...args: Parameters<CourtSelectionService['selectPlayers']>) {
    return this.selection.selectPlayers(...args);
  }

  deselectPlayers(
    ...args: Parameters<CourtSelectionService['deselectPlayers']>
  ) {
    return this.selection.deselectPlayers(...args);
  }

  startMatch(...args: Parameters<CourtMatchService['startMatch']>) {
    return this.matches.startMatch(...args);
  }

  endMatch(...args: Parameters<CourtMatchService['endMatch']>) {
    return this.matches.endMatch(...args);
  }

  getCurrentMatch(...args: Parameters<CourtMatchService['getCurrentMatch']>) {
    return this.matches.getCurrentMatch(...args);
  }

  preSelect(...args: Parameters<CourtPreSelectionService['preSelect']>) {
    return this.preSelection.preSelect(...args);
  }

  cancelPreSelect(
    ...args: Parameters<CourtPreSelectionService['cancelPreSelect']>
  ) {
    return this.preSelection.cancelPreSelect(...args);
  }

  getPreSelect(...args: Parameters<CourtPreSelectionService['getPreSelect']>) {
    return this.preSelection.getPreSelect(...args);
  }

  getSuggestedPlayers(
    ...args: Parameters<CourtSuggestionsService['getSuggestedPlayers']>
  ) {
    return this.suggestions.getSuggestedPlayers(...args);
  }
}
