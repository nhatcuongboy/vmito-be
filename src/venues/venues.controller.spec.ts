import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AdminGuard } from '../auth/guards/admin.guard';
import { VenuesController } from './venues.controller';

describe('VenuesController access', () => {
  it.each([
    'create',
    'findOrCreate',
    'createBulk',
    'update',
    'remove',
  ] as const)('%s is admin only', (method) => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      VenuesController.prototype[method]
    ) as unknown[] | undefined;
    expect(guards).toContain(AdminGuard);
  });
});
