import { describe, it, expect, vi } from 'vitest';
import * as versions from '../../src/core/disguise/version-sync.js';
import { DisguiseWatchManager } from '../../src/core/disguise/disguise-watch-manager.js';
import { SystemUpdateManager } from '../../src/core/system/update-manager.js';

function managers(read: () => unknown) {
  const db = { prepare: () => ({ get: read }) };
  const notify = vi.fn();
  const system = new SystemUpdateManager({ db, notifier: { notify } });
  vi.spyOn(system, '_detectGitDefaults').mockReturnValue({ repo: 'ooks37/channel-proxy-hub', branch: 'main', remote: 'origin' });
  return { system, watch: new DisguiseWatchManager({ db }), notify };
}

describe('automatic update safeguards', () => {
  it.each(['', '{', 'null', '[]', 'false'])('does not mistake damaged settings for first use: %j', value => {
    const { watch, system } = managers(() => ({ value }));
    expect(system.getConfig().autoInstall).toBe(false);
    expect(watch.getConfig()).toMatchObject({ enabled: false, autoDeploy: false, autoPush: false });
  });

  it('stops automatic actions on read failure and recovers after the store returns', () => {
    let offline = true;
    const { watch, system } = managers(() => { if (offline) throw Error('db busy'); });
    expect(watch.getConfig().enabled).toBe(false);
    expect(system.getConfig().autoInstall).toBe(false);
    offline = false;
    expect(system.getConfig().autoInstall).toBe(true);
    expect(watch.getConfig().enabled).toBe(true);
  });

  it('rejects ambiguous switches rather than coercing strings to true', () => {
    const { watch, system } = managers(() => ({ value: '{"autoPush":"false","branch":""}' }));
    expect(watch.getConfig().autoPush).toBe(false);
    expect(system.getConfig().autoInstall).toBe(false);
    expect(() => watch.saveConfig({ autoDeploy: 'false' })).toThrow(/布尔/);
    expect(() => system.updateConfig({ notifyWebhook: 'false' })).toThrow(/布尔/);
  });

  it('counts failures after successful lookup, backs off, notifies once and resets on success', async () => {
    vi.useFakeTimers();
    const { system, notify } = managers(() => undefined);
    vi.spyOn(system, 'checkForUpdates').mockResolvedValue({ hasUpdate: true } as any);
    const install = vi.spyOn(system, 'tryAutoInstall').mockRejectedValue(Error('preflight failed'));
    try {
      system.startAutoCheck();
      for (const delay of [25000, 300000, 600000]) await vi.advanceTimersByTimeAsync(delay);
      expect(system.autoFailures).toBe(3);
      expect(system.lastAutoCheckAt).toBe(Date.now());
      expect(notify).toHaveBeenCalledTimes(1);
      install.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(1200000);
      expect(system.autoFailures).toBe(0);
      expect(install).toHaveBeenCalledTimes(4);
    } finally { system.stopAutoCheck(); vi.useRealTimers(); }
  });
});


describe('persisted client check diagnostics', () => {
  it('distinguishes full, partial, failed and recovered rounds across restarts', async () => {
    const store = new Map<string, string>();
    const db = { prepare: () => ({
      get: (key: string) => store.has(key) ? { value: store.get(key) } : undefined,
      run: (key: string, value: string) => store.set(key, value),
    }) };
    const check = vi.spyOn(versions, 'refreshAllClientVersions');
    const good = Object.fromEntries(Object.entries(versions.CLIENT_VERSION_DEFAULTS).map(([key, def]) =>
      [key, { ok: true, discovered: def.version }]));
    const failed = { ...good, codex: { ok: false, error: 'offline' } };
    const run = async (results: typeof good, failCount = 0) => {
      const checkedCount = Object.keys(results).length;
      check.mockResolvedValueOnce({ results, checkedCount, failCount, okCount: checkedCount - failCount } as any);
      const watch = new DisguiseWatchManager({ db });
      await watch.runCheck({ skipAudit: true, fetcher: vi.fn() });
      return watch.getStatus().state;
    };
    try {
      const first = await run(good);
      expect(first.lastSuccessAt).toBeTruthy();
      await run(failed, 1);
      const second = await run(failed, 1);
      expect(second.latest.codex).toMatchObject({ ok: false, consecutiveFailures: 2,
        version: good.codex.discovered, lastSuccessAt: first.lastSuccessAt });
      const partial = await run({ gemini: good.gemini });
      expect(partial.lastCheckSummary.partial).toBe(true);
      expect(partial.latest.codex).toEqual(second.latest.codex);
      expect(partial.consecutiveFailures).toBe(2);
      check.mockRejectedValueOnce(Error('interrupted'));
      const watch = new DisguiseWatchManager({ db });
      await expect(watch.runCheck()).rejects.toThrow('interrupted');
      expect(watch.getStatus().state).toMatchObject({ lastCheckSummary: { failed: true }, consecutiveFailures: 3, lastSuccessAt: first.lastSuccessAt });
      const recovered = await run(good);
      expect(recovered.consecutiveFailures).toBe(0);
      expect(recovered.latest.codex.consecutiveFailures).toBe(0);
    } finally { check.mockRestore(); }
  });
});
