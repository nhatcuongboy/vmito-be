import { NestExpressApplication } from '@nestjs/platform-express';
import { Controller, Get, Req } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import type { App } from 'supertest/types';
import { TRUSTED_PROXIES } from '../constants/trusted-proxies';
import { UserOrIpThrottlerGuard } from './user-or-ip-throttler.guard';

class TestGuard extends UserOrIpThrottlerGuard {
  static track(req: Request): Promise<string> {
    return TestGuard.prototype.getTracker(
      req as unknown as Record<string, unknown>
    );
  }
}

@Controller()
class TrackerController {
  @Get()
  track(@Req() req: Request) {
    const userId = req.headers['x-test-user'];
    if (userId) Object.assign(req, { user: { userId } });
    return TestGuard.track(req);
  }
}

describe('UserOrIpThrottlerGuard', () => {
  let app: NestExpressApplication;

  /** supertest connects over loopback, which stands in for nginx. */
  const start = async (trustedProxies: string[]) => {
    const module = await Test.createTestingModule({
      controllers: [TrackerController],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.set('trust proxy', trustedProxies);
    await app.init();
  };
  const trackerFor = async (headers: Record<string, string>) =>
    (
      await request(app.getHttpServer() as App)
        .get('/')
        .set(headers)
    ).text;

  afterEach(() => app.close());

  it('gives each visitor behind nginx their own bucket', async () => {
    await start(TRUSTED_PROXIES);
    expect(await trackerFor({ 'X-Forwarded-For': '1.1.1.1' })).toBe(
      'ip-1.1.1.1'
    );
    expect(await trackerFor({ 'X-Forwarded-For': '2.2.2.2' })).toBe(
      'ip-2.2.2.2'
    );
  });

  it('ignores an address the visitor wrote before nginx appended theirs', async () => {
    await start(TRUSTED_PROXIES);
    expect(await trackerFor({ 'X-Forwarded-For': '9.9.9.9, 1.1.1.1' })).toBe(
      'ip-1.1.1.1'
    );
  });

  it('ignores the header from a peer that is not a trusted proxy', async () => {
    await start(['10.0.0.0/8']);
    expect(await trackerFor({ 'X-Forwarded-For': '9.9.9.9' })).toMatch(
      /127\.0\.0\.1$/
    );
  });

  it('buckets signed-in users by id', async () => {
    await start(TRUSTED_PROXIES);
    expect(
      await trackerFor({ 'X-Forwarded-For': '1.1.1.1', 'X-Test-User': 'u1' })
    ).toBe('user-u1');
  });
});
