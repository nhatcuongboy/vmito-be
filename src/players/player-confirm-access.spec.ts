import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { SessionAccessService } from '../common/session-access/session-access.service';
import { PlayersController } from './players.controller';

type TViewer = { userId: string; role: string };

describe('confirming a player', () => {
  const findPlayer = jest.fn();
  const findManager = jest.fn(
    ({ where }: { where: { sessionId_userId: { userId: string } } }) => {
      const permissions = {
        'cohost-players': ['PLAYERS'],
        'cohost-courts': ['COURTS'],
      }[where.sessionId_userId.userId];
      return Promise.resolve(permissions ? { permissions } : null);
    }
  );
  const confirm = jest.fn();
  const controller = new PlayersController(
    { confirm } as never,
    new SessionAccessService(
      {
        player: { findUnique: findPlayer },
        sessionManager: { findUnique: findManager },
      } as never,
      { log: jest.fn(), create: jest.fn(), record: jest.fn() } as never
    )
  );
  const as = (userId: string, role = 'PLAYER'): TViewer => ({ userId, role });
  const dto = { name: 'An' };

  beforeEach(() => {
    confirm.mockReset().mockResolvedValue({ id: 'p1' });
    findPlayer.mockReset().mockResolvedValue({
      userId: 'u-an',
      joinCode: 'CODE1234',
      session: { id: 's1', hostId: 'host', status: 'PREPARING' },
    });
  });

  it.each<[string, string | undefined, TViewer | undefined]>([
    ['a guest with the player code', 'CODE1234', undefined],
    ['a signed-in user with the player code', 'CODE1234', as('x')],
    ['the player', undefined, as('u-an')],
    ['the host', undefined, as('host')],
    ['a co-host who manages players', undefined, as('cohost-players')],
    ['an admin', undefined, as('x', 'ADMIN')],
  ])('allows %s', async (_name, code, user) => {
    await controller.confirm('p1', dto, code, user);

    expect(confirm).toHaveBeenCalledWith('p1', dto);
  });

  it.each<[string, string | undefined, TViewer | undefined]>([
    ['a guest without a code', undefined, undefined],
    ['a guest with an empty code', '', undefined],
    ['a guest with another code', 'WRONG123', undefined],
    ['another signed-in user', undefined, as('x')],
    ['another signed-in user with a wrong code', 'WRONG123', as('x')],
    ['a co-host without the players scope', undefined, as('cohost-courts')],
  ])('refuses %s and saves nothing', async (_name, code, user) => {
    await expect(controller.confirm('p1', dto, code, user)).rejects.toThrow(
      ForbiddenException
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it('does not match a player without a code, or a missing player', async () => {
    findPlayer.mockResolvedValue(null);

    await expect(
      controller.confirm('p1', dto, 'CODE1234', undefined)
    ).rejects.toThrow(ForbiddenException);
    await expect(
      controller.confirm('p1', dto, undefined, as('x'))
    ).rejects.toThrow(NotFoundException);
  });

  it('reads the caller from the token when there is one', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      PlayersController.prototype.confirm
    ) as unknown[];

    expect(guards).toContain(OptionalJwtAuthGuard);
  });
});
