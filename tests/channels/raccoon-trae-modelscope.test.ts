import { describe, it, expect, vi } from 'vitest';
import {
  buildRaccoonHeaders,
  encryptRaccoonPhone,
  createRaccoonChannel,
} from '../../src/channels/raccoon/index.js';
import {
  buildTraeSoloHeaders,
  generateTraeCheckinDeviceId,
  createTraeChannel,
} from '../../src/channels/trae/index.js';
import { createChannelRegistry } from '../../src/channels/registry.js';

describe('Task 6: Raccoon, Trae, and ModelScope CN/Intl Pods', () => {
  it('builds Raccoon desktop headers with persistent per-account x-device-id and encrypts phone via AES-128-CFB', () => {
    const acc: any = {
      id: 'raccoon-1',
      channelId: 'raccoon',
      credentials: { accessToken: 'rac-jwt' },
      fingerprint: { deviceId: '11111111-2222-3333-4444-555555555555' },
    };
    const headers = buildRaccoonHeaders(acc);
    expect(headers['User-Agent']).toBe('@raccoon/office-desktop/1.1.3');
    expect(headers['x-device-id']).toBe('11111111-2222-3333-4444-555555555555');
    expect(headers['x-client-version']).toBe('1.1.3');
    expect(headers['x-platform']).toBe('desktop-windows');
    expect(headers['x-channel']).toBe('official');

    const encrypted = encryptRaccoonPhone('13800138000');
    expect(encrypted).toMatch(/^[0-9a-f]+$/i);
    expect(encrypted.length).toBeGreaterThan(32);
  });

  it('builds Trae SOLO headers matching 20260820 vectors with 3 token headers, omits empty identity fields, and generates 16-digit numeric checkin device id', () => {
    const headers = buildTraeSoloHeaders(
      {
        accessToken: 'trae-jwt-abc',
        uid: '',
        machineId: 'mach-01',
        deviceId: '',
      },
      true
    );
    expect(headers['User-Agent']).toBe('Trae/0.1.61');
    expect(headers['Authorization']).toBe('Cloud-IDE-JWT trae-jwt-abc');
    expect(headers['X-Cloudide-Token']).toBe('trae-jwt-abc');
    expect(headers['X-Ide-Token']).toBe('trae-jwt-abc');
    expect(headers['X-Ide-Version-Code']).toBe('20260820');
    expect(headers['X-Machine-Id']).toBe('mach-01');
    expect('X-Uid' in headers).toBe(false);
    expect('X-Device-Id' in headers).toBe(false);

    const chkDevId = generateTraeCheckinDeviceId();
    expect(chkDevId).toMatch(/^\d{16}$/);
  });

  it('verifies Trae 3-step checkin (status -> claim -> same-device re-check) and Raccoon setting_info + bills verification', async () => {
    let statusCalls = 0;
    const seenDevices: string[] = [];
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (opts.url.includes('checkin_credits/status')) {
          statusCalls++;
          seenDevices.push(opts.headers['X-Device-Id'] || opts.headers['x-device-id'] || '');
          return {
            status: 200,
            data: { code: 0, data: { checked_in: statusCalls >= 2, credits: 100 } },
          };
        }
        if (opts.url.includes('checkin_credits/claim')) {
          seenDevices.push(opts.headers['X-Device-Id'] || opts.headers['x-device-id'] || '');
          return { status: 200, data: { code: 0, data: { checkin_credits: 100, extra_credits: 100 } } };
        }
        if (opts.url.includes('setting_info')) {
          return { status: 200, data: { code: 0, data: { ok: true } } };
        }
        if (opts.url.includes('/points/v1/bills')) {
          const bjToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                list: [
                  { event_name: '每日登录赠送', points: 50, created_at: `${bjToday} 09:00:00`, balance: 350 },
                ],
              },
            },
          };
        }
        return { status: 200, data: { code: 0, data: {} } };
      }),
    };

    const traePod = createTraeChannel(mockTransport);
    const traeAcc: any = {
      id: 'trae-1',
      channelId: 'trae',
      proxyMode: 'bound',
      proxyId: 'p1',
      credentials: { accessToken: 'trae-tok' },
      fingerprint: {},
    };
    const traeRes = await traePod.executeActivity('checkin', traeAcc);
    expect(traeRes.success).toBe(true);
    expect(seenDevices).toHaveLength(3);
    // All 3 requests in the Trae check-in round MUST share the same fresh 16-digit numeric device id
    expect(seenDevices[0]).toMatch(/^\d{16}$/);
    expect(seenDevices[0]).toBe(seenDevices[1]);
    expect(seenDevices[1]).toBe(seenDevices[2]);

    const raccoonPod = createRaccoonChannel(mockTransport);
    const racAcc: any = {
      id: 'raccoon-1',
      channelId: 'raccoon',
      proxyMode: 'bound',
      proxyId: 'p2',
      credentials: { accessToken: 'rac-tok' },
      fingerprint: { deviceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    };
    const racRes = await raccoonPod.executeActivity('checkin', racAcc);
    expect(racRes.success).toBe(true);
    expect(racRes.message).toContain('+50');
  });

  it('registers all 8 isolated channels in createChannelRegistry', () => {
    const registry = createChannelRegistry({} as any);
    expect(Object.keys(registry)).toEqual([
      'workbuddy-cn',
      'workbuddy-intl',
      'zcode-cn',
      'zcode-intl',
      'raccoon',
      'trae',
      'modelscope-cn',
      'modelscope-intl',
    ]);
  });
});
