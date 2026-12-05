import {
  Injectable,
  UnauthorizedException,
  ConflictException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { AuthTokensService } from './services/auth-tokens.service';
import { AuthPasswordService } from './services/auth-password.service';
import { AuthSocialService } from './services/auth-social.service';
import { getErrorMessage } from './auth.constants';
import { UserWithoutPassword } from './auth.types';

export { maskEmail } from './auth.constants';
export type {
  GoogleProfile,
  IZaloProfile,
  IFacebookProfile,
} from './auth.types';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly tokens: AuthTokensService,
    private readonly passwords: AuthPasswordService,
    private readonly social: AuthSocialService
  ) {}

  async validateUser(
    email: string,
    password: string
  ): Promise<UserWithoutPassword | null> {
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user || !user.password) {
      return null;
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      return null;
    }

    const { password: _password, ...result } = user;
    void _password; // Explicitly ignore password
    return result;
  }

  async register(registerDto: RegisterDto, locale?: string) {
    const { email, password, name, phone, gender } = registerDto;

    // Check if user exists
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException(getErrorMessage('userAlreadyExists', locale));
    }

    try {
      // Hash password
      const hashedPassword = await bcrypt.hash(password, 12);

      // Create user
      const user = await this.prisma.user.create({
        data: {
          email,
          password: hashedPassword,
          name,
          role: 'PLAYER',
          phone: phone ?? null,
          gender: gender ?? null,
        },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          phone: true,
          gender: true,
          createdAt: true,
        },
      });

      return user;
    } catch (error) {
      // Handle any unexpected errors
      if (error instanceof ConflictException) {
        throw error;
      }
      throw new ConflictException(getErrorMessage('unexpectedError', locale));
    }
  }

  async login(loginDto: LoginDto) {
    const user: UserWithoutPassword | null = await this.validateUser(
      loginDto.email,
      loginDto.password
    );
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.sign(payload);
    const refreshToken = await this.tokens.generateRefreshToken(user.id);

    // Audit: user logged in via email/password
    this.tokens.logLogin(user);

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.configService.get<string>('auth.jwt.expiresIn') || '15m',
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        image: user.image,
      },
    };
  }

  changePassword(...args: Parameters<AuthPasswordService['changePassword']>) {
    return this.passwords.changePassword(...args);
  }

  getToken(...args: Parameters<AuthTokensService['getToken']>) {
    return this.tokens.getToken(...args);
  }

  adminResetPassword(
    ...args: Parameters<AuthPasswordService['adminResetPassword']>
  ) {
    return this.passwords.adminResetPassword(...args);
  }

  forgotPassword(...args: Parameters<AuthPasswordService['forgotPassword']>) {
    return this.passwords.forgotPassword(...args);
  }

  resetPassword(...args: Parameters<AuthPasswordService['resetPassword']>) {
    return this.passwords.resetPassword(...args);
  }

  verifyResetToken(
    ...args: Parameters<AuthPasswordService['verifyResetToken']>
  ) {
    return this.passwords.verifyResetToken(...args);
  }

  findOrCreateGoogleUser(
    ...args: Parameters<AuthSocialService['findOrCreateGoogleUser']>
  ) {
    return this.social.findOrCreateGoogleUser(...args);
  }

  verifyGoogleOneTap(
    ...args: Parameters<AuthSocialService['verifyGoogleOneTap']>
  ) {
    return this.social.verifyGoogleOneTap(...args);
  }

  findOrCreateZaloUser(
    ...args: Parameters<AuthSocialService['findOrCreateZaloUser']>
  ) {
    return this.social.findOrCreateZaloUser(...args);
  }

  findOrCreateAppleUser(
    ...args: Parameters<AuthSocialService['findOrCreateAppleUser']>
  ) {
    return this.social.findOrCreateAppleUser(...args);
  }

  findOrCreateFacebookUser(
    ...args: Parameters<AuthSocialService['findOrCreateFacebookUser']>
  ) {
    return this.social.findOrCreateFacebookUser(...args);
  }

  generateTokenForUser(
    ...args: Parameters<AuthTokensService['generateTokenForUser']>
  ) {
    return this.tokens.generateTokenForUser(...args);
  }

  generateRefreshToken(
    ...args: Parameters<AuthTokensService['generateRefreshToken']>
  ) {
    return this.tokens.generateRefreshToken(...args);
  }

  refreshTokens(...args: Parameters<AuthTokensService['refreshTokens']>) {
    return this.tokens.refreshTokens(...args);
  }

  createWebViewSession(
    ...args: Parameters<AuthTokensService['createWebViewSession']>
  ) {
    return this.tokens.createWebViewSession(...args);
  }

  exchangeWebViewSession(
    ...args: Parameters<AuthTokensService['exchangeWebViewSession']>
  ) {
    return this.tokens.exchangeWebViewSession(...args);
  }

  logLogin(...args: Parameters<AuthTokensService['logLogin']>) {
    return this.tokens.logLogin(...args);
  }

  revokeWebViewSession(
    ...args: Parameters<AuthTokensService['revokeWebViewSession']>
  ) {
    return this.tokens.revokeWebViewSession(...args);
  }
}
