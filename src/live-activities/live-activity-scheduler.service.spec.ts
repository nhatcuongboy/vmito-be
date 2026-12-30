import { Subject } from 'rxjs';
import { SessionChange, SessionEventType } from '../sessions/sessions.gateway';
import { LiveActivitySchedulerService } from './live-activity-scheduler.service';

describe('LiveActivitySchedulerService', () => {
  const sessionChanged$ = new Subject<SessionChange>();
  const refresh = jest.fn();
  let service: LiveActivitySchedulerService;

  beforeEach(() => {
    jest.useFakeTimers();
    refresh.mockReset().mockResolvedValue(undefined);
    service = new LiveActivitySchedulerService(
      {} as never,
      { sessionChanged$ } as never,
      { refresh } as never
    );
    service.onModuleInit();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  const emit = (eventType?: SessionEventType) =>
    sessionChanged$.next({ sessionId: 's1', eventType });

  it('groups a burst of changes into one refresh', async () => {
    emit(SessionEventType.MATCH_ENDED);
    emit(SessionEventType.SESSION_UPDATED);
    emit();
    await jest.advanceTimersByTimeAsync(499);
    expect(refresh).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a court call', async () => {
    emit(SessionEventType.MATCH_ENDED);
    emit(SessionEventType.PLAYERS_SELECTED);
    await jest.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('never overlaps two refreshes of one session', async () => {
    let finish!: () => void;
    refresh.mockReturnValueOnce(new Promise<void>((r) => (finish = r)));
    emit(SessionEventType.PLAYERS_SELECTED);
    await jest.advanceTimersByTimeAsync(0);
    emit(SessionEventType.PLAYERS_DESELECTED);
    await jest.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps going after a failed refresh', async () => {
    refresh.mockRejectedValueOnce(new Error('db down'));
    emit(SessionEventType.PLAYERS_SELECTED);
    await jest.advanceTimersByTimeAsync(0);
    emit(SessionEventType.PLAYERS_SELECTED);
    await jest.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
