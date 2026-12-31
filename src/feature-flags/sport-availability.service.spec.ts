import { BadRequestException } from '@nestjs/common';
import { SportAvailabilityService } from './sport-availability.service';

describe('SportAvailabilityService', () => {
  const isEnabled = jest.fn();
  const service = new SportAvailabilityService({ isEnabled } as never);

  beforeEach(() => isEnabled.mockReset());

  it('always allows sports without a flag', async () => {
    await expect(service.assertAvailable('BADMINTON')).resolves.toBeUndefined();
    await expect(service.assertAvailable(undefined)).resolves.toBeUndefined();
    expect(isEnabled).not.toHaveBeenCalled();
  });

  it('rejects tennis until its flag is on', async () => {
    isEnabled.mockResolvedValue(false);
    await expect(service.assertAvailable('TENNIS')).rejects.toBeInstanceOf(
      BadRequestException
    );
    isEnabled.mockResolvedValue(true);
    await expect(service.assertAvailable('TENNIS')).resolves.toBeUndefined();
    expect(isEnabled).toHaveBeenCalledWith('TENNIS_ENABLED');
  });

  it('keeps an existing tennis record editable while the flag is off', async () => {
    isEnabled.mockResolvedValue(false);
    await expect(
      service.assertAvailable('TENNIS', 'TENNIS')
    ).resolves.toBeUndefined();
  });
});
