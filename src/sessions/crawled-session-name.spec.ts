import { CrawledSessionService } from './services/crawled-session.service';
import { ExtractedSessionDto } from '../ai/dto/extract-session.dto';

describe('SessionsService crawled session names', () => {
  const setup = (isAvailable = true) => {
    const session = {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'session-1' }),
    };
    const service = new CrawledSessionService(
      {
        session,
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'crawler' }) },
        venue: { findUnique: jest.fn() },
      } as never,
      { get: jest.fn().mockReturnValue('crawler') } as never,
      { isAvailable: jest.fn().mockResolvedValue(isAvailable) } as never
    );
    return { service, session };
  };

  it('skips posts about a sport that is switched off', async () => {
    const { service, session } = setup(false);
    await expect(
      service.createCrawledSession(
        { isRecruitmentPost: true, sportType: 'TENNIS' },
        'https://www.facebook.com/groups/example/posts/2'
      )
    ).resolves.toBeNull();
    expect(session.create).not.toHaveBeenCalled();
  });

  it('prefixes a resolved venue with "Kèo sân"', async () => {
    const { service, session } = setup();
    const extracted: ExtractedSessionDto = {
      isRecruitmentPost: true,
      venue: { name: 'Sân ABC' },
      startTime: '2026-09-21T12:00:00.000Z',
    };

    await service.createCrawledSession(
      extracted,
      'https://www.facebook.com/groups/example/posts/1'
    );

    expect(session.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: 'Kèo sân Sân ABC' }),
      })
    );
  });
});
