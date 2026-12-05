import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { JwtPayload } from '../strategies/jwt.strategy';
import {
  WEB_VIEW_CODE_TTL_MS,
  WEB_VIEW_SESSION_TTL_MS,
} from '../auth.constants';

/** Access/refresh tokens, login audit logging and short-lived web-view sessions. */
@Injectable()
export class AuthTokensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly auditLogsService: AuditLogsService
  ) {}

  /**
   * Generate JWT token for a user (used for OAuth flows)
   */
  async generateTokenForUser(
    user: {
      id: string;
      email: string;
      role: string;
    },
    webViewSessionId?: string
  ) {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      ...(webViewSessionId ? { webViewSessionId } : {}),
    };

    const accessToken = this.jwtService.sign(payload);
    const refreshToken = await this.generateRefreshToken(
      user.id,
      webViewSessionId
    );

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.configService.get<string>('auth.jwt.expiresIn') || '15m',
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
      },
    };
  }

  /**
   * Generate a secure refresh token and store it in the database
   */
  async generateRefreshToken(
    userId: string,
    webViewSessionId?: string
  ): Promise<string> {
    const token = crypto.randomBytes(40).toString('hex');
    const expiresInDays =
      parseInt(
        this.configService
          .get<string>('auth.jwt.refreshExpiresIn')
          ?.replace('d', '') || '7'
      ) || 7;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + expiresInDays);

    await this.prisma.refreshToken.create({
      data: {
        token,
        userId,
        webViewSessionId,
        expiresAt,
      },
    });

    return token;
  }

  /**
   * Refresh access token using a refresh token
   */
  async refreshTokens(token: string) {
    const refreshToken = await this.prisma.refreshToken.findUnique({
      where: { token },
      include: { user: true },
    });

    if (!refreshToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (refreshToken.revoked) {
      // Token reuse detection could be implemented here (revoke all user tokens)
      throw new UnauthorizedException('Refresh token revoked');
    }

    if (refreshToken.webViewSessionId) {
      const session = await this.prisma.webViewSession.findUnique({
        where: { id: refreshToken.webViewSessionId },
        select: { expiresAt: true, revokedAt: true },
      });
      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        throw new UnauthorizedException('Web view session expired');
      }
    }

    if (refreshToken.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token expired');
    }

    // Rotate refresh token: revoke old one, create new one
    await this.prisma.refreshToken.update({
      where: { id: refreshToken.id },
      data: { revoked: true },
    });

    const user = refreshToken.user;
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      ...(refreshToken.webViewSessionId
        ? { webViewSessionId: refreshToken.webViewSessionId }
        : {}),
    };

    const accessToken = this.jwtService.sign(payload);
    const newRefreshToken = await this.generateRefreshToken(
      user.id,
      refreshToken.webViewSessionId ?? undefined
    );

    return {
      accessToken,
      refreshToken: newRefreshToken,
      tokenType: 'Bearer',
      expiresIn: this.configService.get<string>('auth.jwt.expiresIn') || '15m',
    };
  }

  async getToken(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.sign(payload, {
      expiresIn: '24h',
    });

    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: 86400, // 24 hours in seconds
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
      },
    };
  }

  /**
   * Write an audit log entry for a login event. Safe to call from controllers
   * after a successful OAuth or email/password login.
   */
  logLogin(
    user: { id: string; email: string; name: string },
    provider?: string
  ) {
    this.auditLogsService.create({
      action: 'LOGIN',
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      details: provider ? { provider } : undefined,
    });
  }

  async createWebViewSession(userId: string) {
    const code = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + WEB_VIEW_CODE_TTL_MS);
    const session = await this.prisma.webViewSession.create({
      data: {
        userId,
        codeHash: crypto.createHash('sha256').update(code).digest('hex'),
        expiresAt,
      },
      select: { id: true, expiresAt: true },
    });
    return { ...session, code };
  }

  async exchangeWebViewSession(code: string) {
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const now = new Date();
    const session = await this.prisma.$transaction(async (tx) => {
      const candidate = await tx.webViewSession.findUnique({
        where: { codeHash },
        include: { user: true },
      });
      if (
        !candidate ||
        candidate.consumedAt ||
        candidate.revokedAt ||
        candidate.expiresAt <= now
      ) {
        throw new UnauthorizedException('Invalid or expired web view code');
      }
      const consumed = await tx.webViewSession.updateMany({
        where: {
          id: candidate.id,
          consumedAt: null,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: {
          consumedAt: now,
          expiresAt: new Date(now.getTime() + WEB_VIEW_SESSION_TTL_MS),
        },
      });
      if (consumed.count != 1) {
        throw new UnauthorizedException('Invalid or expired web view code');
      }
      return candidate;
    });
    return this.generateTokenForUser(session.user, session.id);
  }

  async revokeWebViewSession(sessionId: string, userId: string) {
    await this.prisma.webViewSession.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
}
