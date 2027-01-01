import { describe, it, expect, vi } from 'vitest';
import { RemoteLoginManager } from '../../src/core/auth/remote-login-manager.js';
import { RemoteBrowserSession, resolveAsciiKeyDescriptor } from '../../src/core/auth/remote-browser-session.js';
import { bootstrapMuseAiWss, parseMuseAiAuthInput, renewMuseAiSessionHttp } from '../../src/core/protocol/muse-ai-hatch.js';

function createFakeRepos() {
  const accounts: any[] = [];
  let seq = 1;
  const accountRepo = {
    listByChannel: vi.fn((channelId: string) => accounts.filter((a) => a.channelId === channelId)),
    create: vi.fn((channelId: string, payload: any) => {
      const acc = { id: `${channelId}-acc-${seq++}`, channelId, enabled: true, ...payload };
      accounts.push(acc);
      return acc;
    }),
    update: vi.fn((channelId: string, id: string, patch: any) => {
      const idx = accounts.findIndex((a) => a.channelId === channelId && a.id === id);
      if (idx === -1) return null;
      accounts[idx] = { ...accounts[idx], ...patch };
      return accounts[idx];
    }),
  };
  const proxyRepo = {
    getById: vi.fn(() => null),
  };
  return { accounts, accountRepo, proxyRepo };
}

function createFakeBrowser(initialCookies: any[] = []) {
  let cookies = initialCookies;
  const closeListeners: Array<(reason?: string) => void> = [];
  const browser: any = {
    isClosed: false,
    setCookies(next: any[]) { cookies = next; },
    getCookies: vi.fn(async () => cookies),
    getSnapshot: vi.fn(() => ({
      active: !browser.isClosed,
      width: 1080,
      height: 760,
      url: 'https://muse.ai/',
      title: 'Muse',
      exitLabel: '服务器直连 (Direct)',
      hasFrame: true,
      allowGoogleOAuth: false,
      googleDiagnostic: null,
    })),
    onClose: vi.fn((fn: (reason?: string) => void) => {
      closeListeners.push(fn);
      return () => {};
    }),
    triggerClose(reason = 'closed') {
      browser.isClosed = true;
      for (const fn of closeListeners) fn(reason);
    },
  };
  return browser;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Muse.ai login & credential parsing regressions (v1.39.9)', () => {
  it('parses cURL, multi-line Cookie headers, strips transient input fields, and prefers updated cookieHeader over stale hatchSess', () => {
    const curlInput = `curl 'https://muse.ai/api/session?vm_state=live' -H 'accept: application/json' -H 'cookie: datr=abc; hatch_sess=sess_curl_1; __Host-hatch_one_tap=ot_curl_1'`;
    const pCurl = parseMuseAiAuthInput({ sessionJson: curlInput, cookieHeader: '', accessToken: '' });
    expect(pCurl.hasCredential).toBe(true);
    expect(pCurl.hatchSess).toBe('sess_curl_1');
    expect(pCurl.credentials.cookieHeader).toBe('datr=abc; hatch_sess=sess_curl_1; __Host-hatch_one_tap=ot_curl_1');
    expect(pCurl.credentials.hasOneTap).toBe(true);
    expect('sessionJson' in pCurl.credentials).toBe(false);
    expect('accessToken' in pCurl.credentials).toBe(false);

    const curlB = `curl 'https://muse.ai/' -b 'hatch_sess=sess_b_2; datr=xyz'`;
    const pCurlB = parseMuseAiAuthInput(curlB);
    expect(pCurlB.hasCredential).toBe(true);
    expect(pCurlB.hatchSess).toBe('sess_b_2');
    expect(pCurlB.credentials.cookieHeader).toBe('hatch_sess=sess_b_2; datr=xyz');

    const headersInput = [
      'GET /api/session HTTP/2',
      'Host: muse.ai',
      'Cookie: hatch_sess=sess_hdr_3; __Host-hatch_one_tap=ot_hdr_3',
      'User-Agent: Mozilla/5.0',
    ].join('\n');
    const pHdr = parseMuseAiAuthInput(headersInput);
    expect(pHdr.hasCredential).toBe(true);
    expect(pHdr.hatchSess).toBe('sess_hdr_3');
    expect(pHdr.credentials.hasOneTap).toBe(true);

    // Editing cookieHeader on an existing account must override stale hatchSess
    const edited = parseMuseAiAuthInput({
      hatchSess: 'sess_old_stale',
      cookieHeader: 'hatch_sess=sess_new_fresh; __Host-hatch_one_tap=ot_new',
    });
    expect(edited.hatchSess).toBe('sess_new_fresh');
    expect(edited.credentials.hatchSess).toBe('sess_new_fresh');
    expect(edited.credentials.hasOneTap).toBe(true);
  });

  it('starts cloud browser login cleanly without timers crash, stores session timer, and cleans up on cancel', async () => {
    const { accountRepo, proxyRepo } = createFakeRepos();
    const transport: any = { requestWithExplicitProxy: vi.fn() };
    const mgr = new RemoteLoginManager(transport, accountRepo, proxyRepo);
    const fakeBrowser = createFakeBrowser([]);

    mgr.browserManager.isAvailable = vi.fn(() => true);
    mgr.browserManager.launch = vi.fn(async () => fakeBrowser);
    mgr.browserManager.get = vi.fn(() => fakeBrowser);
    mgr.browserManager.close = vi.fn(async () => { fakeBrowser.triggerClose('canceled'); });

    const pub = await mgr.start({
      channelId: 'muse-ai',
      mode: 'browser',
      proxyMode: 'direct',
      proxyId: null,
      useCloudBrowser: true,
    });

    expect(pub.channelId).toBe('muse-ai');
    expect(pub.mode).toBe('poll');
    expect(pub.status).toBe('pending');
    expect(pub.cloudBrowserActive).toBe(true);
    expect(pub.authUrl).toBe('https://muse.ai/');

    const rawSession = mgr.sessions.get(pub.loginId);
    expect(rawSession?._internal?.timer).toBeTruthy();

    expect(mgr.cancel(pub.loginId)).toBe(true);
    expect(mgr.sessions.get(pub.loginId)?.status).toBe('canceled');
    expect(mgr.sessions.get(pub.loginId)?._internal).toBeUndefined();
    expect(mgr.browserManager.close).toHaveBeenCalledWith(pub.loginId, '用户已取消登录');
  });

  it('rejects cloud browser login upfront when Chromium is unavailable', async () => {
    const { accountRepo, proxyRepo } = createFakeRepos();
    const mgr = new RemoteLoginManager({} as any, accountRepo, proxyRepo);
    mgr.browserManager.isAvailable = vi.fn(() => false);

    await expect(mgr.start({
      channelId: 'muse-ai',
      mode: 'browser',
      proxyMode: 'direct',
      proxyId: null,
      useCloudBrowser: true,
    })).rejects.toThrow(/Chromium/);
  });

  it('waits for One-Tap grace window, ignores foreign domains, verifies /api/session, rotates Set-Cookie, and saves account', async () => {
    const { accounts, accountRepo, proxyRepo } = createFakeRepos();
    const transport: any = {
      requestWithExplicitProxy: vi.fn(async (_mode: string, _proxy: any, opts: any) => {
        expect(opts.url).toContain('/api/session?vm_state=live');
        expect(opts.headers.Cookie).toContain('hatch_sess=sess_browser_1');
        expect(opts.headers.Cookie).toContain('__Host-hatch_one_tap=ot_browser_1');
        expect(opts.headers.Cookie).not.toContain('evil_sess');
        return {
          status: 200,
          headers: { 'set-cookie': ['hatch_sess=sess_rotated_2; Path=/; HttpOnly'] },
          data: { status: 'assigned', vm_id: 'hatch-vm-9988', vm_state: 'RUNNING', endpoint_url: 'wss://hatch-vm-9988.metaaivm.com/' },
        };
      }),
    };
    const mgr = new RemoteLoginManager(transport, accountRepo, proxyRepo);
    const createdIds: string[] = [];
    mgr.onAccountCreated = (_cid: string, id: string) => createdIds.push(id);

    const fakeBrowser = createFakeBrowser([
      { name: 'hatch_sess', value: 'evil_sess', domain: 'evil-muse.ai' },
    ]);
    let pollCalls = 0;
    fakeBrowser.getCookies = vi.fn(async () => {
      pollCalls += 1;
      if (pollCalls === 1) {
        // First tick: only foreign domain cookie -> ignored
        return [{ name: 'hatch_sess', value: 'evil_sess', domain: 'evil-muse.ai' }];
      }
      if (pollCalls === 2) {
        // Second tick: hatch_sess appears before __Host-hatch_one_tap -> grace wait
        return [{ name: 'hatch_sess', value: 'sess_browser_1', domain: 'muse.ai' }];
      }
      // Third tick: __Host-hatch_one_tap lands -> proceed to /api/session verify
      return [
        { name: 'hatch_sess', value: 'evil_sess', domain: 'evil-muse.ai' },
        { name: 'hatch_sess', value: 'sess_browser_1', domain: 'muse.ai' },
        { name: '__Host-hatch_one_tap', value: 'ot_browser_1', domain: 'muse.ai' },
        { name: 'datr', value: 'datr_1', domain: '.muse.ai' },
      ];
    });

    mgr.browserManager.isAvailable = vi.fn(() => true);
    mgr.browserManager.launch = vi.fn(async () => fakeBrowser);
    mgr.browserManager.get = vi.fn(() => fakeBrowser);
    mgr.browserManager.close = vi.fn(async () => { fakeBrowser.triggerClose('done'); });

    const pub = await mgr.start({
      channelId: 'muse-ai',
      mode: 'browser',
      proxyMode: 'direct',
      proxyId: null,
      useCloudBrowser: true,
    });

    await waitForCondition(() => mgr.getStatus(pub.loginId)?.status === 'completed');

    const status = mgr.getStatus(pub.loginId);
    expect(status?.status).toBe('completed');
    expect(status?.hint).toContain('One-Tap');
    expect(accounts).toHaveLength(1);
    expect(accounts[0].name).toBe('Muse.ai-m-9988');
    expect(accounts[0].credentials.vmId).toBe('hatch-vm-9988');
    expect(accounts[0].credentials.hatchSess).toBe('sess_rotated_2');
    expect(accounts[0].credentials.cookieHeader).toContain('__Host-hatch_one_tap=ot_browser_1');
    expect(accounts[0].credentials.hasOneTap).toBe(true);
    expect(accounts[0].credentials.refreshedAt).toBeGreaterThan(0);
    expect(createdIds).toEqual([accounts[0].id]);
    expect(mgr.browserManager.close).toHaveBeenCalledWith(pub.loginId, 'Muse.ai 登录成功');
  });

  it('keeps browser login pending when /api/session returns 401 and surfaces browser-closed hint', async () => {
    const { accounts, accountRepo, proxyRepo } = createFakeRepos();
    const transport: any = {
      requestWithExplicitProxy: vi.fn(async () => ({
        status: 401,
        headers: {},
        data: { error: 'unauthenticated' },
      })),
    };
    const mgr = new RemoteLoginManager(transport, accountRepo, proxyRepo);
    const fakeBrowser = createFakeBrowser([
      { name: 'hatch_sess', value: 'sess_not_ready', domain: 'muse.ai' },
      { name: '__Host-hatch_one_tap', value: 'ot_1', domain: 'muse.ai' },
    ]);

    mgr.browserManager.isAvailable = vi.fn(() => true);
    mgr.browserManager.launch = vi.fn(async () => fakeBrowser);
    mgr.browserManager.get = vi.fn(() => (fakeBrowser.isClosed ? null : fakeBrowser));
    mgr.browserManager.close = vi.fn(async () => { fakeBrowser.triggerClose('closed'); });

    const pub = await mgr.start({
      channelId: 'muse-ai',
      mode: 'browser',
      proxyMode: 'direct',
      proxyId: null,
      useCloudBrowser: true,
    });

    await waitForCondition(() => transport.requestWithExplicitProxy.mock.calls.length >= 2);
    expect(mgr.getStatus(pub.loginId)?.status).toBe('pending');
    expect(accounts).toHaveLength(0);

    fakeBrowser.triggerClose('user closed');
    await waitForCondition(() => String(mgr.getStatus(pub.loginId)?.hint || '').includes('已关闭'));
    expect(mgr.getStatus(pub.loginId)?.status).toBe('pending');
    mgr.cancel(pub.loginId);
  });

  it('direct token mode validates cookie against custom baseUrl, rejects 401, and enriches vmId on 200', async () => {
    const { accounts, accountRepo, proxyRepo } = createFakeRepos();
    const transport: any = {
      requestWithExplicitProxy: vi.fn(async (_mode: string, _proxy: any, opts: any) => {
        if (String(opts.headers?.Cookie || '').includes('expired_tok')) {
          return { status: 401, headers: {}, data: { error: 'expired' } };
        }
        return {
          status: 200,
          headers: { 'set-cookie': ['hatch_sess=sess_fresh_tok; Path=/'] },
          data: { status: 'assigned', vm_id: 'vm-direct-42', vm_state: 'RUNNING' },
        };
      }),
    };
    const mgr = new RemoteLoginManager(transport, accountRepo, proxyRepo);

    await expect(mgr.start({
      channelId: 'muse-ai',
      mode: 'token',
      proxyMode: 'direct',
      proxyId: null,
      sessionJson: 'hatch_sess=expired_tok',
      baseUrl: 'http://127.0.0.1:19999',
    })).rejects.toThrow(/失效|401/);
    expect(accounts).toHaveLength(0);

    const res = await mgr.start({
      channelId: 'muse-ai',
      mode: 'token',
      proxyMode: 'direct',
      proxyId: null,
      sessionJson: `curl 'http://127.0.0.1:19999/api/session' -H 'cookie: hatch_sess=valid_tok; __Host-hatch_one_tap=ot_tok'`,
      baseUrl: 'http://127.0.0.1:19999',
    });
    expect(res.status).toBe('completed');
    expect(accounts).toHaveLength(1);
    expect(accounts[0].credentials.vmId).toBe('vm-direct-42');
    expect(accounts[0].credentials.hatchSess).toBe('sess_fresh_tok');
    expect(accounts[0].credentials.hasOneTap).toBe(true);
    expect('sessionJson' in accounts[0].credentials).toBe(false);
  });

  it('cloud browser maps every printable ASCII symbol (including ., -, @, _, +) to accurate Windows VK codes without triggering VK_DELETE/arrows', async () => {
    // Regression: '.' charCode 46 was previously sent as windowsVirtualKeyCode=46 (VK_DELETE)
    expect(resolveAsciiKeyDescriptor('.')).toEqual({ key: '.', code: 'Period', keyCode: 190, modifiers: 0, unmodified: '.' });
    expect(resolveAsciiKeyDescriptor('@')).toEqual({ key: '@', code: 'Digit2', keyCode: 50, modifiers: 8, unmodified: '2' });
    expect(resolveAsciiKeyDescriptor('-')).toEqual({ key: '-', code: 'Minus', keyCode: 189, modifiers: 0, unmodified: '-' });
    expect(resolveAsciiKeyDescriptor('_')).toEqual({ key: '_', code: 'Minus', keyCode: 189, modifiers: 8, unmodified: '-' });
    expect(resolveAsciiKeyDescriptor('+')).toEqual({ key: '+', code: 'Equal', keyCode: 187, modifiers: 8, unmodified: '=' });

    const forbiddenControlVks = new Set([33, 34, 35, 36, 37, 38, 39, 40, 45, 46]);
    for (let code = 0x20; code <= 0x7e; code++) {
      const ch = String.fromCharCode(code);
      const desc = resolveAsciiKeyDescriptor(ch);
      expect(desc, `missing descriptor for ${JSON.stringify(ch)}`).toBeTruthy();
      expect(forbiddenControlVks.has(desc!.keyCode), `${JSON.stringify(ch)} mapped to navigation/delete VK ${desc!.keyCode}`).toBe(false);
    }

    const cdpCalls: Array<{ method: string; params: any }> = [];
    const sess: any = new RemoteBrowserSession({
      loginId: 'kb-test',
      channelId: 'muse-ai',
      url: 'https://muse.ai/',
      proxy: null,
    });
    sess.cdp = {
      isOpen: true,
      send: vi.fn(async (method: string, params: any) => {
        cdpCalls.push({ method, params });
        return {};
      }),
    };

    await sess.dispatchInput({ type: 'text', text: 'a.b@c.com' });
    const dotDown = cdpCalls.find((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'rawKeyDown' && c.params?.key === '.');
    const dotChar = cdpCalls.find((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'char' && c.params?.text === '.');
    const atDown = cdpCalls.find((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'rawKeyDown' && c.params?.key === '@');
    expect(dotDown?.params?.code).toBe('Period');
    expect(dotDown?.params?.windowsVirtualKeyCode).toBe(190);
    expect(dotChar?.params?.windowsVirtualKeyCode).toBe(190);
    expect(atDown?.params?.code).toBe('Digit2');
    expect(atDown?.params?.windowsVirtualKeyCode).toBe(50);
    expect(atDown?.params?.modifiers).toBe(8);
  });

  it('surfaces explicit vm_resolution_issue as HTTP 403 and skips redundant wake-poll when vm_state is UNKNOWN', async () => {
    const noAccessTransport: any = {
      requestJson: vi.fn(async () => ({
        status: 200,
        headers: {},
        data: {
          status: 'unavailable',
          vm_resolution_issue: {
            kind: 'explicit_unavailable',
            title: "You don't have access yet",
            summary: 'Access is currently limited.',
          },
        },
      })),
    };
    await expect(
      bootstrapMuseAiWss(noAccessTransport, { id: 'a1' }, { cookieHeader: 'hatch_sess=s1' }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("You don't have access yet"),
    });

    const calls: string[] = [];
    const unknownVmTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        calls.push(opts.url);
        if (opts.url.includes('/api/session')) {
          return {
            status: 200,
            headers: {},
            data: {
              status: 'assigned',
              vm_id: 'vm-unk-1',
              vm_state: 'UNKNOWN',
              endpoint_url: 'wss://vm-unk-1.metaaivm.com/',
            },
          };
        }
        return {
          status: 200,
          headers: {},
          data: { token: 'tok-ok', notary_token: 'endorsement.v1.abc' },
        };
      }),
    };
    const info = await renewMuseAiSessionHttp(unknownVmTransport, { id: 'a2' }, { cookieHeader: 'hatch_sess=s2' }, { wakeVm: true });
    expect(info.ok).toBe(true);
    expect(calls.filter((u) => u.includes('/api/hatch/vm/wake'))).toHaveLength(0);
    expect(calls.filter((u) => u.includes('/api/session'))).toHaveLength(1);
  });
});
