import { expect, it, vi } from 'vitest';
import { DisguiseWatchManager, summarizeRollout } from '../../src/core/disguise/disguise-watch-manager.js';

const now = Date.parse('2026-12-30T08:00Z');
const old = { key: 'a', to: '1.9', detectedAt: '2026-12-30T06:00Z' };
const fresh = { key: 'a', to: '1.10', detectedAt: '2026-12-30T07:58Z' };
const clients = { a: { activeVersion: '1.8' } };
it('keeps the oldest unresolved time and newest target regardless of input order', () => {
  for (const pendingUpdates of [[old, fresh], [fresh, old]]) {
    const result = summarizeRollout({ pendingUpdates }, clients, 60, now);
    expect(result.stalledCount).toBe(1);
    expect(result.pending).toMatchObject([{ target: '1.10', active: '1.8', stalled: true }]);
  }
});
it('ignores caught-up targets, manual deployments and successful probes', () => {
  const state = { pendingUpdates: [old, fresh], lastSuccessAt: old.detectedAt,
    history: [{ type: 'update-deployed', auto: false, at: fresh.detectedAt }] };
  expect(summarizeRollout(state, { a: { activeVersion: '1.9' } }, 60, now)).toMatchObject({ stalledCount: 0, lastAutoDeployAt: null });
  expect(summarizeRollout(state, { a: { activeVersion: '2.0' } }, 60, now).pending).toEqual([]);
  expect(summarizeRollout(state, {}, 60, now).unknown).toBe(2);
});
it('does not equate an automatic deployment record with convergence', () => {
  const history = [{ type: 'update-deployed', auto: true, at: fresh.detectedAt }];
  expect(summarizeRollout({ history, pendingUpdates: [old] }, clients, 60, now)).toMatchObject({ stalledCount: 1, lastAutoDeployAt: fresh.detectedAt });
});
it('honors notification settings and groups stalled alerts', () => {
  const notify = vi.fn();
  const watch = new DisguiseWatchManager({ notifier: { notify } });
  const cfg = { ...watch.getConfig(), enabled: true, autoDeploy: true, notifyWebhook: false };
  vi.spyOn(watch, '_readConfig').mockReturnValue(cfg);
  vi.spyOn(watch, '_readState').mockReturnValue({ ...watch._readState(), pendingUpdates: [{ key: 'raccoon', to: '999.0', detectedAt: '2020-01-01' }] });
  watch._warnStalled();
  expect(notify).not.toHaveBeenCalled();
  cfg.notifyWebhook = true;
  watch._warnStalled();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }), expect.objectContaining({ dedupeMs: 43200000 }));
});
