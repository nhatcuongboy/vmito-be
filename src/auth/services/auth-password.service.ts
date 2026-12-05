import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../../mail/mail.service';
import { ChangePasswordDto } from '../dto/change-password.dto';
import { ResetPasswordDto } from '../dto/reset-password.dto';
import { ForgotPasswordDto } from '../dto/forgot-password.dto';
import { AdminResetPasswordDto } from '../dto/admin-reset-password.dto';
import {
  PASSWORD_RESET_IDENTIFIER_PREFIX,
  PASSWORD_RESET_SUCCESS_MESSAGE,
  maskEmail,
} from '../auth.constants';

/** Password changes, admin resets and the forgot/reset-password email flow. */
@Injectable()
export class AuthPasswordService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService
  ) {}

  async changePassword(userId: string, changePasswordDto: ChangePasswordDto) {
    const { currentPassword, newPassword } = changePasswordDto;

    // Get user from database
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || !user.password) {
      throw new BadRequestException('User not found or no password set');
    }

    // Verify current password
    const isCurrentPasswordValid = await bcrypt.compare(
      currentPassword,
      user.password
    );

    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    // Hash new password
    const hashedNewPassword = await bcrypt.hash(newPassword, 12);

    // Update password
    await this.prisma.user.update({
      where: { id: userId },
      data: { password: hashedNewPassword },
    });

    return { message: 'Password updated successfully' };
  }

  async adminResetPassword(resetPasswordDto: AdminResetPasswordDto) {
    const { email, newPassword } = resetPasswordDto;

    // Admin authorization is now handled by the controller guard

    // Check if user exists
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // Update password
    await this.prisma.user.update({
      where: { email },
      data: { password: hashedPassword },
    });

    return {
      message: 'Password reset successfully',
      userId: user.id,
      email: user.email,
    };
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    const email = forgotPasswordDto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true },
    });

    if (!user) {
      return { message: PASSWORD_RESET_SUCCESS_MESSAGE };
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = this.hashPasswordResetToken(rawToken);
    const expiresInMinutes = this.getPasswordResetTtlMinutes();
    const expiresAt = this.getPasswordResetExpiry(expiresInMinutes);
    const identifier = this.getPasswordResetIdentifier(email);

    await this.prisma.verificationToken.deleteMany({
      where: { identifier },
    });

    await this.prisma.verificationToken.create({
      data: {
        identifier,
        token: tokenHash,
        expires: expiresAt,
      },
    });

    const resetUrl = this.buildPasswordResetUrl(
      forgotPasswordDto.redirectUrl,
      forgotPasswordDto.locale,
      rawToken
    );

    try {
      await this.mailService.sendPasswordResetEmail({
        to: user.email,
        resetUrl,
        locale: forgotPasswordDto.locale,
        expiresInMinutes,
      });
    } catch {
      return { message: PASSWORD_RESET_SUCCESS_MESSAGE };
    }

    return { message: PASSWORD_RESET_SUCCESS_MESSAGE };
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    const tokenHash = this.hashPasswordResetToken(resetPasswordDto.token);
    const resetToken = await this.prisma.verificationToken.findUnique({
      where: { token: tokenHash },
    });

    if (
      !resetToken ||
      !resetToken.identifier.startsWith(PASSWORD_RESET_IDENTIFIER_PREFIX) ||
      resetToken.expires < new Date()
    ) {
      if (resetToken) {
        await this.prisma.verificationToken.deleteMany({
          where: {
            identifier: resetToken.identifier,
            token: resetToken.token,
          },
        });
      }
      throw new BadRequestException('Invalid or expired password reset token');
    }

    const email = resetToken.identifier.slice(
      PASSWORD_RESET_IDENTIFIER_PREFIX.length
    );
    const hashedPassword = await bcrypt.hash(resetPasswordDto.newPassword, 12);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { email },
        data: { password: hashedPassword },
      }),
      this.prisma.verificationToken.deleteMany({
        where: { identifier: resetToken.identifier },
      }),
      this.prisma.refreshToken.updateMany({
        where: { user: { email }, revoked: false },
        data: { revoked: true },
      }),
    ]);

    return { message: 'Password reset successfully' };
  }

  async verifyResetToken(
    token: string
  ): Promise<{ valid: boolean; maskedEmail: string }> {
    if (!token) {
      throw new BadRequestException('Invalid or expired password reset token');
    }

    const tokenHash = this.hashPasswordResetToken(token);
    const resetToken = await this.prisma.verificationToken.findUnique({
      where: { token: tokenHash },
    });

    if (
      !resetToken ||
      !resetToken.identifier.startsWith(PASSWORD_RESET_IDENTIFIER_PREFIX) ||
      resetToken.expires < new Date()
    ) {
      if (resetToken) {
        await this.prisma.verificationToken.deleteMany({
          where: {
            identifier: resetToken.identifier,
            token: resetToken.token,
          },
        });
      }
      throw new BadRequestException('Invalid or expired password reset token');
    }

    const email = resetToken.identifier.slice(
      PASSWORD_RESET_IDENTIFIER_PREFIX.length
    );

    return {
      valid: true,
      maskedEmail: maskEmail(email),
    };
  }

  private getPasswordResetIdentifier(email: string): string {
    return `${PASSWORD_RESET_IDENTIFIER_PREFIX}${email}`;
  }

  private hashPasswordResetToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private getPasswordResetTtlMinutes(): number {
    return (
      Number(
        this.configService.get<string>('PASSWORD_RESET_TOKEN_TTL_MINUTES')
      ) || 60
    );
  }

  private getPasswordResetExpiry(ttlMinutes: number): Date {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + ttlMinutes);
    return expiresAt;
  }

  private buildPasswordResetUrl(
    redirectUrl: string,
    locale: string | undefined,
    token: string
  ): string {
    const frontendUrl =
      this.configService.get<string>('frontendUrl') || 'http://localhost:3000';
    const corsOrigin = this.configService.get<string[] | string>(
      'app.cors.origin'
    );
    const configuredOrigins = Array.isArray(corsOrigin)
      ? corsOrigin
      : (corsOrigin || '')
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean);
    const fallbackPath = `/${locale || 'vi'}/auth/reset-password`;
    const fallbackUrl = new URL(fallbackPath, frontendUrl);
    const allowedOrigins = new Set([
      new URL(frontendUrl).origin,
      ...configuredOrigins
        .map((origin) => {
          try {
            return new URL(origin).origin;
          } catch {
            return '';
          }
        })
        .filter(Boolean),
    ]);

    let url = fallbackUrl;
    try {
      const candidateUrl = new URL(redirectUrl);
      if (allowedOrigins.has(candidateUrl.origin)) {
        url = candidateUrl;
      }
    } catch {
      url = fallbackUrl;
    }

    url.searchParams.set('token', token);
    return url.toString();
  }
}
