import {
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

/**
 * Lets guests through, but answers 401 when a token was sent and is no longer
 * valid. For public reads whose content depends on the caller: clients refresh
 * and retry on 401, so an organizer never edits a form filled from the guest
 * version of the data.
 */
@Injectable()
export class RefreshableOptionalJwtAuthGuard extends OptionalJwtAuthGuard {
  handleRequest<TUser = unknown>(
    err: unknown,
    user: TUser | false | null,
    info: unknown,
    context: ExecutionContext
  ): TUser | undefined {
    const caller = super.handleRequest(err, user, info, context);
    const { headers } = context.switchToHttp().getRequest<Request>();
    if (!caller && headers.authorization) throw new UnauthorizedException();
    return caller;
  }
}
