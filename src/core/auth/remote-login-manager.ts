import crypto from 'node:crypto';
import type { AccountRecord, ChannelId, ProxyMode, ProxyRecord } from '../../types/channel.js';
import type { AccountTransport } from '../egress/account-transport.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';
import { randomDigits } from '../disguise/fingerprint-store.js';
import { WB_CN_BILLING_ORIGIN, WB_INTL_ORIGIN } from '../../channels/workbuddy-shared/disguise.js';
import { ZCODE_APP_VERSION, ZCODE_REGIONS, decodeJwtUserId } from '../../channels/zcode-shared/disguise.js';
import { encryptRaccoonPhone, RACCOON_ORIGIN } from '../../channels/raccoon/index.js';
import {
  TRAE_DEVICE_BRAND,
  TRAE_IDE_VERSION,
  TRAE_IDE_VERSION_CODE,
  TRAE_OS_VERSION,
  TRAE_SOLO_CLIENT_ID,
} from '../../channels/trae/index.js';
import { MODELSCOPE_SITES } from '../../channels/modelscope-shared/core.js';

export interface RemoteLoginStartInput {
  channelId: ChannelId;
  mode?: 'poll' | 'paste_callback' | 'phone' | 'token';
  proxyMode: ProxyMode;
  proxyId: string | null;
  accountName?: string;
  phone?: string;
  password?: string;
  smsCode?: string;
  accessToken?: string;
}

export interface RemoteLoginSession {
  loginId: string;
  channelId: ChannelId;
  mode: 'poll' | 'paste_callback' | 'phone' | 'token';
  proxyMode: ProxyMode;
  proxyId: string | null;
  accountName: string;
  status: 'pending' | 'completed' | 'failed' | 'canceled';
  authUrl?: string;
  state: string;
  hint: string;
  error?: string;
  accountId?: string;
  createdAt: number;
  expiresAt: number;
  // Internal ephemeral secrets (never serialized to UI)
  _internal?: {
    pollToken?: string;
    flowId?: string;
    codeVerifier?: string;
    deviceId?: string;
    machineId?: string;
    devicePublicKey?: string;
    devicePrivateKey?: string;
    loginHost?: string;
    callbackUrl?: string;
    endpoint?: string;
    timer?: ReturnType<typeof setInterval>;
    polling?: boolean;
  };
}

function isAllowedTraeLoginHost(rawHost: string): boolean {
  try {
    const u = new URL(rawHost);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return (
      host === 'trae.cn' ||
      host.endsWith('.trae.cn') ||
      host === 'trae.com.cn' ||
      host.endsWith('.trae.com.cn') ||
      host === 'trae.ai' ||
      host.endsWith('.trae.ai')
    );
  } catch {
    return false;
  }
}

function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function generateEcP256KeyPair(): { publicPem: string; privatePem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicPem: publicKey, privatePem: privateKey };
}

function applyZCodeInterstitial(region: 'cn' | 'intl', authorizeUrl: string): string {
  const zcodeOrigin = ZCODE_REGIONS[region].zcodeOrigin;
  const interstitial = `${zcodeOrigin}/app/oauth/login?redirect=${encodeURIComponent('zcode://oauth/callback')}&app_version=${ZCODE_APP_VERSION}`;
  const paramName = region === 'cn' ? 'redirect' : 'redirect_uri';
  try {
    const u = new URL(authorizeUrl);
    u.searchParams.set(paramName, interstitial);
    return u.toString();
  } catch {
    const sep = authorizeUrl.includes('?') ? '&' : '?';
    return `${authorizeUrl}${sep}${paramName}=${encodeURIComponent(interstitial)}`;
  }
}

export class RemoteLoginManager {
  private readonly sessions = new Map<string, RemoteLoginSession>();

  constructor(
    private readonly transport: AccountTransport,
    private readonly accountRepo: AccountRepo,
    private readonly proxyRepo: ProxyRepo
  ) {}

  private resolveProxyStrict(channelId: ChannelId, proxyMode: ProxyMode, proxyId: string | null): ProxyRecord | null {
    if (proxyMode === 'direct') return null;
    if (!proxyId) {
      throw new Error('已选择代理模式，请先在登录弹窗中指定一个代理节点（禁止裸连）');
    }
    const px = this.proxyRepo.getById(channelId, proxyId);
    if (!px) {
      throw new Error(`本专区找不到指定的代理节点 (${proxyId})，已阻断远程登录`);
    }
    return px;
  }

  private publicSession(s: RemoteLoginSession): Omit<RemoteLoginSession, '_internal'> {
    const { _internal: _ignored, ...pub } = s;
    return pub;
  }

  getStatus(loginId: string): Omit<RemoteLoginSession, '_internal'> | null {
    const s = this.sessions.get(loginId);
    if (!s) return null;
    if (s.status === 'pending' && Date.now() > s.expiresAt) {
      this.stopTimer(s);
      s.status = 'failed';
      s.error = '远程登录已超时（5 分钟），请重新发起';
    }
    return this.publicSession(s);
  }

  cancel(loginId: string): boolean {
    const s = this.sessions.get(loginId);
    if (!s) return false;
    this.stopTimer(s);
    if (s.status === 'pending') {
      s.status = 'canceled';
    }
    return true;
  }

  private stopTimer(s: RemoteLoginSession): void {
    if (s._internal?.timer) {
      clearInterval(s._internal.timer);
      s._internal.timer = undefined;
    }
  }

  async start(input: RemoteLoginStartInput): Promise<Omit<RemoteLoginSession, '_internal'> & { account?: AccountRecord }> {
    const proxy = this.resolveProxyStrict(input.channelId, input.proxyMode, input.proxyId);
    const loginId = `login-${input.channelId}-${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const expiresAt = now + 5 * 60_000;
    const defaultName = (input.accountName || '').trim() || `${input.channelId}-${crypto.randomBytes(3).toString('hex')}`;

    // 1. WorkBuddy CN / Intl: Cloud OAuth State Polling (Zero localhost callback needed!)
    if (input.channelId === 'workbuddy-cn' || input.channelId === 'workbuddy-intl') {
      const endpoint = input.channelId === 'workbuddy-cn' ? WB_CN_BILLING_ORIGIN : WB_INTL_ORIGIN;
      const platform = input.channelId === 'workbuddy-cn' ? 'workbuddy-cn' : 'workbuddy-ai';
      const initRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
        input.proxyMode,
        proxy,
        {
          method: 'POST',
          url: `${endpoint}/v2/plugin/auth/state?platform=${platform}`,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: {},
          timeoutMs: 20_000,
        }
      );
      const data = initRes.data?.data ?? initRes.data ?? {};
      const state = String(data.state || '');
      const authUrl = String(data.authUrl || data.auth_url || '');
      if (!state || !authUrl) {
        throw new Error(`WorkBuddy 发起远程登录失败 (HTTP ${initRes.status}): ${initRes.rawText.slice(0, 160)}`);
      }
      const session: RemoteLoginSession = {
        loginId,
        channelId: input.channelId,
        mode: 'poll',
        proxyMode: input.proxyMode,
        proxyId: input.proxyId,
        accountName: defaultName,
        status: 'pending',
        authUrl,
        state,
        hint: '请在本地浏览器打开上方授权链接完成登录，Linux 服务器正通过所选代理自动轮询取证…',
        createdAt: now,
        expiresAt,
        _internal: { endpoint },
      };
      this.sessions.set(loginId, session);
      this.startWorkBuddyPolling(session, proxy);
      return this.publicSession(session);
    }

    // 2. ZCode CN / Intl: Cloud CLI OAuth Polling with region-specific interstitial param
    if (input.channelId === 'zcode-cn' || input.channelId === 'zcode-intl') {
      const region = input.channelId === 'zcode-cn' ? 'cn' : 'intl';
      const cfg = ZCODE_REGIONS[region];
      const pollToken = crypto.randomBytes(32).toString('hex');
      const initRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
        input.proxyMode,
        proxy,
        {
          method: 'POST',
          url: `${cfg.zcodeOrigin}/api/v1/oauth/cli/init`,
          headers: {
            Authorization: `Bearer ${pollToken}`,
            'Content-Type': 'application/json',
          },
          body: { provider: cfg.upstreamProvider },
          timeoutMs: 20_000,
        }
      );
      const data = initRes.data?.data ?? {};
      const flowId = String(data.flow_id || '');
      const rawAuthUrl = String(data.authorize_url || '');
      if (!flowId || !rawAuthUrl) {
        throw new Error(`ZCode ${cfg.label}发起远程登录失败 (HTTP ${initRes.status}): ${initRes.rawText.slice(0, 160)}`);
      }
      const authUrl = applyZCodeInterstitial(region, rawAuthUrl);
      const pollSec = Math.max(2, Number(data.poll_interval_sec || 3));
      const session: RemoteLoginSession = {
        loginId,
        channelId: input.channelId,
        mode: 'poll',
        proxyMode: input.proxyMode,
        proxyId: input.proxyId,
        accountName: defaultName,
        status: 'pending',
        authUrl,
        state: flowId,
        hint: '请在本地浏览器打开授权链接完成登录（已自动补齐云端中转页），Linux 服务器正通过所选代理轮询换取 apiKey + JWT…',
        createdAt: now,
        expiresAt,
        _internal: { pollToken, flowId },
      };
      this.sessions.set(loginId, session);
      this.startZCodePolling(session, region, pollSec * 1000, proxy);
      return this.publicSession(session);
    }

    // 3. Trae: Headless Linux PKCE + EC P-256 + Local Browser Callback URL Paste
    if (input.channelId === 'trae') {
      const pkce = generatePkcePair();
      const keyPair = generateEcP256KeyPair();
      const deviceId = randomDigits(16);
      const machineId = crypto.randomUUID();
      const virtualPort = 32000 + crypto.randomInt(0, 28000);
      const callbackUrl = `http://127.0.0.1:${virtualPort}/authorize`;

      let loginHost = 'https://api.trae.cn';
      try {
        const guidanceRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
          input.proxyMode,
          proxy,
          {
            method: 'POST',
            url: 'https://api.trae.cn/cloudide/api/v3/trae/GetLoginGuidance',
            headers: { 'Content-Type': 'application/json', 'User-Agent': `Trae/${TRAE_IDE_VERSION}` },
            body: {},
            timeoutMs: 10_000,
          }
        );
        const host = guidanceRes.data?.data?.loginHost || guidanceRes.data?.loginHost;
        if (typeof host === 'string' && isAllowedTraeLoginHost(host)) {
          loginHost = host.replace(/\/+$/, '');
        }
      } catch (err: any) {
        if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
          throw err; // Fail-Closed: never silently ignore a dead/missing bound proxy!
        }
        // Fallback to default CN login host when upstream guidance endpoint itself is temporarily unavailable
      }

      // Build Trae authorization URL keeping auth_callback_url unencoded for official frontend regex
      const loginTraceId = crypto.randomUUID();
      const params = new URLSearchParams({
        client_id: TRAE_SOLO_CLIENT_ID,
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        login_trace_id: loginTraceId,
        auth_from: 'solo',
        hide_saas_login: 'true',
        x_device_id: deviceId,
        x_machine_id: machineId,
        x_device_brand: TRAE_DEVICE_BRAND,
        x_device_type: 'windows',
        x_os_version: TRAE_OS_VERSION,
        x_ide_version: TRAE_IDE_VERSION,
        x_ide_version_code: TRAE_IDE_VERSION_CODE,
      });
      const authUrl = `${loginHost}/login?${params.toString()}&auth_callback_url=${callbackUrl}`;

      const session: RemoteLoginSession = {
        loginId,
        channelId: 'trae',
        mode: 'paste_callback',
        proxyMode: input.proxyMode,
        proxyId: input.proxyId,
        accountName: defaultName,
        status: 'pending',
        authUrl,
        state: loginTraceId,
        hint: '在本地电脑浏览器打开上方链接并授权。浏览器跳转到 http://127.0.0.1:...（提示无法连接很正常），请直接复制浏览器地址栏整串网址粘贴到下方输入框即可完成换证！',
        createdAt: now,
        expiresAt: now + 15 * 60_000,
        _internal: {
          codeVerifier: pkce.verifier,
          deviceId,
          machineId,
          devicePublicKey: keyPair.publicPem,
          devicePrivateKey: keyPair.privatePem,
          loginHost,
          callbackUrl,
        },
      };
      this.sessions.set(loginId, session);
      return this.publicSession(session);
    }

    // 4. Raccoon: Phone+Password AES-128-CFB Direct Login OR OAuth Callback Paste
    if (input.channelId === 'raccoon') {
      if (input.mode === 'phone') {
        const phone = (input.phone || '').trim();
        const password = (input.password || '').trim();
        if (!phone || (!password && !input.smsCode)) {
          throw new Error('请输入小浣熊手机号与密码（或短信验证码）');
        }
        const encryptedPhone = encryptRaccoonPhone(phone);
        const deviceId = crypto.randomUUID();
        const loginRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
          input.proxyMode,
          proxy,
          {
            method: 'POST',
            url: `${RACCOON_ORIGIN}/api/web/auth/v1/login`,
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': '@raccoon/office-desktop/1.1.3',
              'x-device-id': deviceId,
              'x-platform': 'desktop-windows',
            },
            body: input.smsCode
              ? { phone: encryptedPhone, code: input.smsCode.trim(), login_type: 'sms' }
              : { phone: encryptedPhone, password, login_type: 'password' },
            timeoutMs: 20_000,
          }
        );
        const d = loginRes.data?.data ?? {};
        const accessToken = String(d.access_token || d.accessToken || '');
        if (!accessToken) {
          throw new Error(`小浣熊直登失败 (HTTP ${loginRes.status}): ${loginRes.data?.msg || loginRes.rawText.slice(0, 160)}`);
        }
        const account = this.accountRepo.create('raccoon', {
          name: (input.accountName || '').trim() || `小浣熊-${phone.slice(-4)}`,
          proxyMode: input.proxyMode,
          proxyId: input.proxyId,
          credentials: {
            accessToken,
            refreshToken: d.refresh_token || d.refreshToken || '',
            phone,
          },
          fingerprint: { deviceId },
        });
        const session: RemoteLoginSession = {
          loginId,
          channelId: 'raccoon',
          mode: 'phone',
          proxyMode: input.proxyMode,
          proxyId: input.proxyId,
          accountName: account.name,
          status: 'completed',
          state: loginId,
          hint: '手机号 AES-128-CFB 走代理直登成功',
          accountId: account.id,
          createdAt: now,
          expiresAt,
        };
        this.sessions.set(loginId, session);
        return { ...this.publicSession(session), account };
      }

      // OAuth callback paste flow for Raccoon
      const state = crypto.randomUUID();
      const u = new URL('/code/authorize', RACCOON_ORIGIN);
      u.searchParams.set('login_source', 'desktop');
      u.searchParams.set('appname', '办公小浣熊客户端');
      u.searchParams.set('state', state);
      const session: RemoteLoginSession = {
        loginId,
        channelId: 'raccoon',
        mode: 'paste_callback',
        proxyMode: input.proxyMode,
        proxyId: input.proxyId,
        accountName: defaultName,
        status: 'pending',
        authUrl: u.toString(),
        state,
        hint: '在本地浏览器完成小浣熊登录后，复制跳转的 office-raccoon://auth/callback?code=...&state=... 粘贴到下方输入框，Linux 后端将通过所选代理换证。',
        createdAt: now,
        expiresAt,
      };
      this.sessions.set(loginId, session);
      return this.publicSession(session);
    }

    // 5. ModelScope CN / Intl: ms- Token Probe via bound proxy
    if (input.channelId === 'modelscope-cn' || input.channelId === 'modelscope-intl') {
      const region = input.channelId === 'modelscope-cn' ? 'cn' : 'intl';
      const site = MODELSCOPE_SITES[region];
      const token = (input.accessToken || '').trim();
      if (!token) {
        throw new Error(`请输入 ${site.name} 的 ms- 令牌`);
      }
      const probeRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
        input.proxyMode,
        proxy,
        {
          method: 'GET',
          url: `${site.webOrigin}/api/v1/users/info`,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            Origin: site.webOrigin,
            Referer: `${site.webOrigin}/`,
          },
          timeoutMs: 20_000,
        }
      );
      const probeBizFailed =
        probeRes.data?.Success === false ||
        probeRes.data?.success === false ||
        (probeRes.data?.Code !== undefined && Number(probeRes.data.Code) !== 0 && Number(probeRes.data.Code) !== 200);
      if (probeRes.status === 401 || probeRes.status === 403 || probeBizFailed) {
        throw new Error(
          `ms- 令牌探活被拒绝 (HTTP ${probeRes.status}): ${probeRes.data?.Message || '请检查令牌是否属于 ' + site.badge}`
        );
      }
      const info = probeRes.data?.Data ?? probeRes.data?.data ?? {};
      const havanaId = String(info.HavanaId ?? info.Id ?? '');
      const moli = info.MoliBalance ?? info.Points ?? null;
      const targetId = havanaId ? `${input.channelId}-${havanaId}` : undefined;
      const existingAcc = targetId ? this.accountRepo.getById(input.channelId, targetId) : null;
      const account = existingAcc
        ? this.accountRepo.update(input.channelId, existingAcc.id, {
            name: (input.accountName || '').trim() || String(info.Name || existingAcc.name),
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            remainCredits: moli !== null ? Number(moli) : existingAcc.remainCredits,
            credentials: { ...existingAcc.credentials, accessToken: token, userId: havanaId },
          })!
        : this.accountRepo.create(input.channelId, {
            id: targetId,
            name: (input.accountName || '').trim() || String(info.Name || defaultName),
            proxyMode: input.proxyMode,
            proxyId: input.proxyId,
            remainCredits: moli !== null ? Number(moli) : null,
            credentials: { accessToken: token, userId: havanaId },
          });
      const session: RemoteLoginSession = {
        loginId,
        channelId: input.channelId,
        mode: 'token',
        proxyMode: input.proxyMode,
        proxyId: input.proxyId,
        accountName: account.name,
        status: 'completed',
        state: loginId,
        hint: 'ms- 令牌已走所选代理探活入库',
        accountId: account.id,
        createdAt: now,
        expiresAt,
      };
      this.sessions.set(loginId, session);
      return { ...this.publicSession(session), account };
    }

    throw new Error(`不支持远程登录的专区: ${input.channelId}`);
  }

  async submitCallback(
    channelId: ChannelId,
    loginId: string,
    rawCallbackUrl: string
  ): Promise<{ session: Omit<RemoteLoginSession, '_internal'>; account: AccountRecord }> {
    const session = this.sessions.get(loginId);
    if (!session || session.channelId !== channelId) {
      throw new Error('找不到对应的远程登录会话（可能已过期或取消），请重新发起登录');
    }
    if (session.status !== 'pending') {
      throw new Error(`当前登录会话状态为 ${session.status}，无法重复提交回调`);
    }
    if (Date.now() > session.expiresAt) {
      this.stopTimer(session);
      session.status = 'failed';
      session.error = '登录会话已过期，请重新发起登录';
      session._internal = undefined;
      throw new Error(session.error);
    }
    const proxy = this.resolveProxyStrict(channelId, session.proxyMode, session.proxyId);
    const trimmed = rawCallbackUrl.trim();

    if (channelId === 'trae') {
      let queryParams: URLSearchParams;
      try {
        const parsed = trimmed.includes('://') ? new URL(trimmed) : new URL(`http://127.0.0.1/authorize?${trimmed.replace(/^\?/, '')}`);
        queryParams = parsed.searchParams;
      } catch {
        throw new Error('Trae 回调地址格式无法解析，请粘贴包含 authCode=... 的完整网址');
      }
      const errParam = queryParams.get('error') || queryParams.get('errorMsg') || '';
      if (errParam) {
        session.status = 'failed';
        session.error = errParam;
        session._internal = undefined;
        throw new Error(`Trae 上游返回登录错误: ${errParam}`);
      }
      const authCode = (queryParams.get('authCode') || queryParams.get('code') || '').trim();
      const directRefresh = (queryParams.get('refreshToken') || '').trim();
      const rawLoginHost = (queryParams.get('loginHost') || '').trim();
      if (rawLoginHost && !isAllowedTraeLoginHost(rawLoginHost)) {
        throw new Error(`回调参数中的 loginHost 不受信任 (${rawLoginHost})，已拦截潜在 SSRF`);
      }
      const loginHost = (rawLoginHost || session._internal?.loginHost || 'https://api.trae.cn').replace(/\/+$/, '');
      if (!authCode && !directRefresh) {
        throw new Error('粘贴的回调地址中既没有 authCode 也没有 refreshToken');
      }

      let accessToken = directRefresh;
      let refreshToken = directRefresh;
      let uid = '';
      if (authCode) {
        const exRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
          session.proxyMode,
          proxy,
          {
            method: 'POST',
            url: `${loginHost}/trae/api/v3/oauth/ExchangeToken`,
            headers: { 'Content-Type': 'application/json', 'User-Agent': `Trae/${TRAE_IDE_VERSION}` },
            body: {
              ClientID: TRAE_SOLO_CLIENT_ID,
              AuthCode: authCode,
              CodeVerifier: session._internal?.codeVerifier || '',
              RedirectURI: session._internal?.callbackUrl || '',
              DeviceInfo: {
                DeviceID: session._internal?.deviceId || '',
                MachineID: session._internal?.machineId || '',
                DeviceBrand: 'Microsoft',
                DeviceModel: TRAE_DEVICE_BRAND,
                DevicePublicKey: session._internal?.devicePublicKey || '',
              },
            },
            timeoutMs: 20_000,
          }
        );
        const d = exRes.data?.data ?? exRes.data ?? {};
        accessToken = String(d.accessToken || d.access_token || d.refreshToken || '');
        refreshToken = String(d.refreshToken || d.refresh_token || '');
        uid = String(d.uid || d.userId || '');
        if (!accessToken) {
          throw new Error(`Trae 换证失败 (HTTP ${exRes.status}): ${exRes.rawText.slice(0, 160)}`);
        }
      }

      const account = this.accountRepo.create('trae', {
        name: session.accountName,
        proxyMode: session.proxyMode,
        proxyId: session.proxyId,
        maxConcurrency: 8,
        credentials: {
          accessToken,
          refreshToken,
          uid,
          machineId: session._internal?.machineId || '',
          deviceId: session._internal?.deviceId || '',
          apiHost: loginHost,
        },
        fingerprint: {
          deviceId: session._internal?.deviceId,
          machineId: session._internal?.machineId,
          devicePublicKey: session._internal?.devicePublicKey,
          devicePrivateKey: session._internal?.devicePrivateKey,
        },
      });
      session.status = 'completed';
      session.accountId = account.id;
      session._internal = undefined;
      return { session: this.publicSession(session), account };
    }

    if (channelId === 'raccoon') {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error('小浣熊回调地址无效，需要 office-raccoon://auth/callback?code=...&state=...');
      }
      if (parsed.protocol !== 'office-raccoon:' || parsed.hostname.toLowerCase() !== 'auth' || parsed.pathname !== '/callback') {
        throw new Error('回调地址协议不匹配，必须是 office-raccoon://auth/callback');
      }
      const code = (parsed.searchParams.get('code') || '').trim();
      const state = (parsed.searchParams.get('state') || '').trim();
      if (!code) throw new Error('回调地址缺少授权码 code');
      if (state !== session.state) {
        throw new Error('回调 state 校验不匹配，拒绝写入凭证（防止跨会话注入）');
      }
      const deviceId = crypto.randomUUID();
      const exRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
        session.proxyMode,
        proxy,
        {
          method: 'POST',
          url: `${RACCOON_ORIGIN}/api/web/auth/v1/login_with_authorization_code`,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': '@raccoon/office-desktop/1.1.3',
            'x-device-id': deviceId,
          },
          body: { authorization_code: code },
          timeoutMs: 20_000,
        }
      );
      if (Number(exRes.data?.code) === 200035) {
        throw new Error('授权码已失效 (code=200035)，请重新发起小浣熊网页登录');
      }
      const d = exRes.data?.data ?? {};
      const accessToken = String(d.access_token || d.accessToken || '');
      if (!accessToken) {
        throw new Error(`小浣熊换证失败 (HTTP ${exRes.status}): ${exRes.rawText.slice(0, 160)}`);
      }
      const account = this.accountRepo.create('raccoon', {
        name: session.accountName,
        proxyMode: session.proxyMode,
        proxyId: session.proxyId,
        credentials: {
          accessToken,
          refreshToken: d.refresh_token || d.refreshToken || '',
          userId: String(d.user_id || d.userId || ''),
        },
        fingerprint: { deviceId },
      });
      session.status = 'completed';
      session.accountId = account.id;
      return { session: this.publicSession(session), account };
    }

    throw new Error(`专区 ${channelId} 不需要回调 URL 粘贴`);
  }

  private startWorkBuddyPolling(session: RemoteLoginSession, proxy: ProxyRecord | null): void {
    const endpoint = session._internal!.endpoint!;
    const timer = setInterval(async () => {
      if (session._internal?.polling) return;
      if (session.status !== 'pending' || Date.now() > session.expiresAt) {
        this.stopTimer(session);
        if (session.status === 'pending') {
          session.status = 'failed';
          session.error = 'WorkBuddy 远程登录超时';
        }
        session._internal = undefined;
        return;
      }
      session._internal!.polling = true;
      try {
        const pollRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
          session.proxyMode,
          proxy,
          {
            method: 'GET',
            url: `${endpoint}/v2/plugin/auth/token?state=${encodeURIComponent(session.state)}`,
            headers: { Accept: 'application/json' },
            timeoutMs: 15_000,
          }
        );
        if (session.status !== 'pending') return;
        const d = pollRes.data?.data ?? pollRes.data ?? {};
        const accessToken = String(d.accessToken || d.access_token || '');
        if (!accessToken) return; // Still pending

        this.stopTimer(session);
        session.status = 'completed';
        const account = this.accountRepo.create(session.channelId, {
          name: session.accountName,
          proxyMode: session.proxyMode,
          proxyId: session.proxyId,
          credentials: {
            accessToken,
            refreshToken: d.refreshToken || d.refresh_token || '',
            uid: String(d.uid || d.userId || ''),
            domain: String(d.domain || ''),
            endpoint,
          },
        });
        session.accountId = account.id;
        session._internal = undefined;
      } catch (err: any) {
        if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
          this.stopTimer(session);
          session.status = 'failed';
          session.error = err.message;
          session._internal = undefined;
        }
      } finally {
        if (session._internal) session._internal.polling = false;
      }
    }, 3000);
    session._internal!.timer = timer;
  }

  private startZCodePolling(
    session: RemoteLoginSession,
    region: 'cn' | 'intl',
    intervalMs: number,
    proxy: ProxyRecord | null
  ): void {
    const cfg = ZCODE_REGIONS[region];
    const flowId = session._internal!.flowId!;
    const pollToken = session._internal!.pollToken!;

    const timer = setInterval(async () => {
      if (session._internal?.polling) return;
      if (session.status !== 'pending' || Date.now() > session.expiresAt) {
        this.stopTimer(session);
        if (session.status === 'pending') {
          session.status = 'failed';
          session.error = 'ZCode 远程登录超时';
        }
        session._internal = undefined;
        return;
      }
      session._internal!.polling = true;
      try {
        const pollRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
          session.proxyMode,
          proxy,
          {
            method: 'GET',
            url: `${cfg.zcodeOrigin}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`,
            headers: { Authorization: `Bearer ${pollToken}`, Accept: 'application/json' },
            timeoutMs: 15_000,
          }
        );
        if (session.status !== 'pending') return;
        if (pollRes.status >= 400 && pollRes.status < 500 && pollRes.status !== 408 && pollRes.status !== 429) {
          this.stopTimer(session);
          session.status = 'failed';
          session.error = `ZCode 轮询被拒绝 (HTTP ${pollRes.status})`;
          session._internal = undefined;
          return;
        }
        const d = pollRes.data?.data ?? {};
        if (d.status !== 'ready') return;

        this.stopTimer(session);
        const jwt = String(d.token || d.jwt || '');
        const providerBlock = d[cfg.upstreamProvider] ?? {};
        const oauthAccessToken = String(providerBlock.access_token || '');
        let apiKey = String(d.api_key || oauthAccessToken || '');

        // Exchange OAuth access_token for coding-plan API Key strictly via bound proxy
        if (oauthAccessToken) {
          try {
            const keyRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
              session.proxyMode,
              proxy,
              {
                method: 'GET',
                url: `${cfg.oauthBase}/api-keys`,
                headers: { Authorization: `Bearer ${oauthAccessToken}`, Accept: 'application/json' },
                timeoutMs: 15_000,
              }
            );
            const list = keyRes.data?.data?.list ?? keyRes.data?.data ?? [];
            if (Array.isArray(list) && list.length > 0) {
              const firstKey = String(list[0].api_key || list[0].apiKey || list[0].key || '').trim();
              if (firstKey) apiKey = firstKey;
            }
          } catch {
            // Keep existing apiKey/oauthAccessToken if key list endpoint unavailable
          }
        }

        const userId = String(d.user?.id || decodeJwtUserId(jwt) || '');
        session.status = 'completed';
        const account = this.accountRepo.create(session.channelId, {
          name: session.accountName,
          proxyMode: session.proxyMode,
          proxyId: session.proxyId,
          maxConcurrency: 3,
          credentials: {
            apiKey,
            jwt,
            userId,
            zcodePlan: apiKey ? 'coding-plan' : 'start-plan',
          },
          fingerprint: { deviceMid: crypto.randomUUID() },
        });
        session.accountId = account.id;
        session._internal = undefined;
      } catch (err: any) {
        if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
          this.stopTimer(session);
          session.status = 'failed';
          session.error = err.message;
          session._internal = undefined;
        }
      } finally {
        if (session._internal) session._internal.polling = false;
      }
    }, intervalMs);
    session._internal!.timer = timer;
  }

  shutdown(): void {
    for (const s of this.sessions.values()) {
      this.stopTimer(s);
    }
    this.sessions.clear();
  }
}
