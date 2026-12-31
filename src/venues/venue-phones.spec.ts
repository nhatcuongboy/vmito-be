import { ValidationPipe } from '@nestjs/common';
import { CreateVenueDto } from './dto/create-venue.dto';
import { UpdateVenueDto } from './dto/update-venue.dto';
import { VenueWriteService } from './services/venue-write.service';
import { normalizeAdditionalPhones } from './venue-phones.util';

describe('normalizeAdditionalPhones', () => {
  it('strips spaces, trims labels and drops blank ones', () => {
    expect(
      normalizeAdditionalPhones([
        { number: ' 028 3812 3456 ', label: '  Bàn ' },
        { number: '1900 1234', label: ' ' },
      ])
    ).toEqual([
      { number: '02838123456', label: 'Bàn' },
      { number: '19001234' },
    ]);
  });

  it('drops the primary number and duplicates across +84 spellings', () => {
    expect(
      normalizeAdditionalPhones(
        [
          { number: '+84 901 234 567' },
          { number: '0912345678' },
          { number: '84912345678' },
        ],
        '0901 234 567'
      )
    ).toEqual([{ number: '0912345678' }]);
  });

  it('ignores malformed stored values', () => {
    expect(normalizeAdditionalPhones(null)).toEqual([]);
    expect(normalizeAdditionalPhones([null, 'x', { label: 'a' }])).toEqual([]);
  });
});

describe('additionalPhones validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const validate = (additionalPhones: unknown) =>
    pipe.transform(
      { additionalPhones },
      { type: 'body', metatype: UpdateVenueDto }
    );

  it('accepts mobiles, landlines, hotlines and an empty list', async () => {
    await expect(
      validate([
        { number: '+84 901 234 567', label: 'Đặt sân' },
        { number: '028 3812 3456' },
        { number: '1900 1234' },
      ])
    ).resolves.toBeDefined();
    await expect(validate([])).resolves.toBeDefined();
  });

  it.each([
    ['text', [{ number: 'gọi chủ sân' }]],
    ['two numbers in one entry', [{ number: '0901234567/0912345678' }]],
    ['unknown keys', [{ number: '0901234567', foo: 1 }]],
    ['too many entries', Array(5).fill({ number: '0901234567' })],
  ])('rejects %s', async (_name, value) => {
    await expect(validate(value)).rejects.toThrow();
  });
});

describe('VenueWriteService additionalPhones', () => {
  const stored = [{ number: '0912345678', label: 'Quản lý' }];
  const update = jest.fn();
  const create = jest.fn();
  const service = new VenueWriteService(
    {
      venue: {
        update,
        create,
        findUnique: jest.fn(({ where }: { where: { id?: string } }) =>
          where.id
            ? {
                name: 'Sân A',
                phone: '0901234567',
                additionalPhones: stored,
                sportType: 'BADMINTON',
                sportTypes: ['BADMINTON'],
                address: '1 A',
              }
            : null
        ),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as never,
    {
      extractStreetAndWard: () => ({ streetAddress: '1 A', wardOld: null }),
      resolve: () => null,
    } as never
  );
  const written = (mock: jest.Mock) =>
    (mock.mock.calls[0] as [{ data: { additionalPhones: unknown } }])[0].data
      .additionalPhones;

  beforeEach(() => {
    update.mockReset();
    create.mockReset();
  });

  it('keeps stored numbers when an older client omits the field', async () => {
    await service.update('v1', { phone: '0987654321' });
    expect(written(update)).toEqual(stored);
  });

  it('drops an extra number once it becomes the primary one', async () => {
    await service.update('v1', { phone: '0912345678' });
    expect(written(update)).toEqual([]);
  });

  it('replaces or clears the list when it is sent', async () => {
    await service.update('v1', { additionalPhones: [] });
    expect(written(update)).toEqual([]);
  });

  it('creates a venue without the field as an empty list', async () => {
    await service.create({ name: 'Sân B', address: '1 B' } as CreateVenueDto);
    expect(written(create)).toEqual([]);
  });
});
