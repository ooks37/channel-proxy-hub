import { describe, expect, it } from 'vitest';
import { quotaUpdateFromUsage } from '../../src/channels/codex/index.js';
import { quotaLines, quotaWindow } from '../../web/overlays/cph-quota-windows.js';

describe('subscription quota windows', () => {
  it('displays independent remaining quotas and Beijing reset times, including zero', () => {
    const { quotaUpdate: q } = quotaUpdateFromUsage({ rate_limit: {
      primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: Date.parse('2099-02-03T00:00Z') / 1000 },
      secondary_window: { used_percent: 100, limit_window_seconds: 604800, reset_after_seconds: 7200 },
    } });
    expect(q.remainCredits).toBe(0);
    expect(quotaLines(q.packages)).toContain('5 小时 · 剩余 58%\n02-03 08:00 重置（北京）\n每周 · 剩余 0%');
    expect(q.packages[1].resetAt).toBeGreaterThan(Date.now());
  });
  it('does not invent missing windows or reuse stale percentages', () => {
    const { quotaUpdate: q } = quotaUpdateFromUsage({ rate_limit: { primary_window: { used_percent: '' } } });
    expect(q.packages).toEqual([]);
    expect(quotaLines([{ name: '积分包', remain: 1, total: 2 }])).toBe('');
    expect(quotaWindow({ name: '10080 分钟窗口', total: 100, remain: 80, expiryAt: 123 }).value).toBe('待刷新');
  });
  it.each(['5h 窗口 · PRO', 'Core·5小时', '近 7 天', '每周窗口 · Pro', '[model] 300 分钟窗口', '7天窗口'])('keeps provider labels: %s', name => {
    expect(quotaLines([{ name, remain: 10, total: 40 }])).toContain('剩余 25%');
  });
});
