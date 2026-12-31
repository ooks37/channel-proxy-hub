import { afterEach, expect, it, vi } from 'vitest';
import { checkAdminSession } from '../../web/overlays/cph-session.js';
import { readFileSync } from 'node:fs';

afterEach(() => vi.unstubAllGlobals());

it.each(['upstream', 'expired', 'timeout', 'invalid', 'relogin', 'proxy401'])('401 session recheck: %s', async scenario => {
  let token = 'test-session';
  const dispatchEvent = vi.fn();
  vi.stubGlobal('window', { dispatchEvent });
  vi.stubGlobal('localStorage', { getItem: () => token, removeItem: () => { token = ''; } });
  const fetch = vi.fn(async () => {
    if (scenario === 'timeout') throw new Error('timeout');
    if (scenario === 'relogin') token = 'new-session';
    if (scenario === 'invalid') return new Response('not json');
    return Response.json({ authenticated: scenario === 'upstream' }, { status: scenario === 'proxy401' ? 401 : 200 });
  });
  vi.stubGlobal('fetch', fetch);
  await checkAdminSession(token);
  expect(fetch).toHaveBeenCalledWith('/api/auth/status', expect.objectContaining({ cache: 'no-store', headers: { Authorization: 'Bearer test-session' } }));
  expect(token).toBe(scenario === 'expired' ? '' : scenario === 'relogin' ? 'new-session' : 'test-session');
  expect(dispatchEvent).toHaveBeenCalledTimes(scenario === 'expired' ? 1 : 0);
});

it('guards both the shared console client and direct model test stream', () => {
  const bundle = readFileSync('web/release/index-BFEKiyvp.js', 'utf8');
  expect(bundle).toContain('vt.status===401&&await cphCheckAdminSession(it)');
  expect(bundle).toContain('a.status===401&&r!=="/api/auth/login"&&await cphCheckAdminSession(t)');
  expect(bundle).not.toContain('new CustomEvent("cph:unauthorized")');
});
