import { describe, expect, it } from 'vitest';
process.env.DATABASE_URL ??= 'postgresql://x:y@localhost/z';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-0123456789abcdef0123456789';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-0123456789abcdef012345678';
const { decide, SYNC_INTERVAL_MS } = await import('./services/sync-keepalive.js');
const now = new Date('2026-11-30T15:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

describe('sincronização de reserva — decisão', () => {
  it('sem fonte vencida não dispara', () => { expect(decide({ dueSources: 0, lastScheduledAt: null, inProgress: 0, now }).reason).toBe('no-sources'); });
  it('lote em andamento não dispara', () => { expect(decide({ dueSources: 3, lastScheduledAt: ago(60 * 60_000), inProgress: 1, now }).reason).toBe('in-progress'); });
  it('lote agendado há menos de 20 min não dispara', () => { expect(decide({ dueSources: 3, lastScheduledAt: ago(SYNC_INTERVAL_MS - 1000), inProgress: 0, now }).reason).toBe('recent-run'); });
  it('fonte vencida e último lote há 20 min ou mais → dispara', () => {
    expect(decide({ dueSources: 1, lastScheduledAt: ago(SYNC_INTERVAL_MS), inProgress: 0, now })).toEqual({ due: true, reason: 'due' });
    expect(decide({ dueSources: 1, lastScheduledAt: null, inProgress: 0, now }).due).toBe(true);
    expect(decide({ dueSources: 5, lastScheduledAt: ago(15 * 60 * 60_000), inProgress: 0, now }).due).toBe(true); // o caso real: última às 00:03, agora 15:58
  });
});
