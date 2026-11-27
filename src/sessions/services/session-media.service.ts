/// <reference types="multer" />
import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ImageCategory } from '@prisma/client';
import { CloudinaryService } from '../../cloudinary/cloudinary.service';
import { UserImagesService } from '../../user-images/user-images.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';

/** Session cover photo, gallery images and banner. */
@Injectable()
export class SessionMediaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly userImagesService: UserImagesService,
    private readonly sessionAccess: SessionAccessService
  ) {}

  async uploadCoverPhoto(
    sessionId: string,
    file: Express.Multer.File,
    userId: string,
    role?: string
  ) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.sessionAccess.assertAccess(session, userId, role, 'SESSION');

    // Delete old cover photo if exists
    if (session.coverPhotoPublicId) {
      await this.cloudinaryService.deleteImage(session.coverPhotoPublicId);
    }

    // Upload new cover photo
    const uploadResult =
      await this.cloudinaryService.uploadSessionCoverPhoto(file);

    // Save to user's image gallery
    if (userId) {
      await this.userImagesService.createFromUploadResult(
        userId,
        uploadResult,
        ImageCategory.SESSION_COVER,
        file.originalname
      );
    }

    // Update session with new cover photo
    const updatedSession = await this.prisma.session.update({
      where: { id: sessionId },
      data: {
        coverPhoto: uploadResult.secureUrl,
        coverPhotoPublicId: uploadResult.publicId,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        venue: true,
        feeConfig: true,
      },
    });

    return updatedSession;
  }

  async deleteCoverPhoto(sessionId: string, userId: string, role?: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.sessionAccess.assertAccess(session, userId, role, 'SESSION');

    // Delete cover photo from Cloudinary if exists
    if (session.coverPhotoPublicId) {
      await this.cloudinaryService.deleteImage(session.coverPhotoPublicId);
    }

    // Update session to remove cover photo
    const updatedSession = await this.prisma.session.update({
      where: { id: sessionId },
      data: {
        coverPhoto: null,
        coverPhotoPublicId: null,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        venue: true,
        feeConfig: true,
      },
    });

    return updatedSession;
  }

  async updateSessionImages(
    sessionId: string,
    images: string[],
    imagePublicIds: string[],
    userId: string,
    role?: string
  ) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.sessionAccess.assertAccess(session, userId, role, 'SESSION');

    if (images.length > 5) {
      throw new BadRequestException('Maximum 5 images allowed per session');
    }

    if (images.length !== imagePublicIds.length) {
      throw new BadRequestException(
        'Images and imagePublicIds must have the same length'
      );
    }

    const updatedSession = await this.prisma.session.update({
      where: { id: sessionId },
      data: {
        images,
        imagePublicIds,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        venue: true,
        feeConfig: true,
      },
    });

    return updatedSession;
  }

  async updateSessionBanner(
    sessionId: string,
    coverPhoto: string,
    coverPhotoPublicId: string,
    userId: string,
    role?: string
  ) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.sessionAccess.assertAccess(session, userId, role, 'SESSION');

    const updatedSession = await this.prisma.session.update({
      where: { id: sessionId },
      data: {
        coverPhoto,
        coverPhotoPublicId,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        venue: true,
        feeConfig: true,
      },
    });

    return updatedSession;
  }
}
