import { SeasonalTheme } from './seasonal-themes.constants';
import { SeasonalThemesService } from './seasonal-themes.service';

describe('SeasonalThemesService', () => {
  const featureFlag = {
    findMany: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
  };
  const prisma = {
    featureFlag,
    $transaction: jest.fn((run: (tx: unknown) => unknown) =>
      run({ featureFlag })
    ),
  };
  const auditLogs = { create: jest.fn() };
  const actor = { userId: 'admin-1' };
  let service: SeasonalThemesService;

  beforeEach(() => {
    jest.clearAllMocks();
    featureFlag.findMany.mockResolvedValue([]);
    service = new SeasonalThemesService(prisma as never, auditLogs as never);
  });

  it('lists every theme, with a missing flag row as off', async () => {
    featureFlag.findMany.mockResolvedValue([
      { key: 'HOME_CHRISTMAS_EFFECT_ENABLED', enabled: true },
    ]);

    await expect(service.list()).resolves.toEqual([
      { theme: SeasonalTheme.CHRISTMAS, enabled: true },
      { theme: SeasonalTheme.LUNAR_NEW_YEAR, enabled: false },
    ]);
  });

  it('turns the other themes off when one is turned on', async () => {
    await service.setEnabled(SeasonalTheme.LUNAR_NEW_YEAR, true, actor);

    expect(featureFlag.updateMany).toHaveBeenCalledWith({
      where: { key: { in: ['HOME_CHRISTMAS_EFFECT_ENABLED'] }, enabled: true },
      data: { enabled: false },
    });
    expect(featureFlag.upsert).toHaveBeenCalledWith({
      where: { key: 'HOME_LUNAR_NEW_YEAR_EFFECT_ENABLED' },
      create: { key: 'HOME_LUNAR_NEW_YEAR_EFFECT_ENABLED', enabled: true },
      update: { enabled: true },
    });
    expect(auditLogs.create).toHaveBeenCalledTimes(1);
  });

  it('leaves the other themes alone when one is turned off', async () => {
    await service.setEnabled(SeasonalTheme.CHRISTMAS, false, actor);

    expect(featureFlag.updateMany).not.toHaveBeenCalled();
  });
});
