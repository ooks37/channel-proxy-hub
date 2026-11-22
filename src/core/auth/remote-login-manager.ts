import crypto from 'node:crypto';
import type { AccountRecord, ChannelId, ProxyMode, ProxyRecord } from '../../types/channel.js';
import type { AccountTransport } from '../egress/account-transport.js';
import type { AccountRepo } from '../../db/repos/account-repo.js';
import type { ProxyRepo } from '../../db/repos/proxy-repo.js';
import { randomDigits } from '../disguise/fingerprint-store.js';
import {
  decodeWorkBuddyJwtMeta,
  WB_CN_CHAT_ORIGIN,
  WB_INTL_ORIGIN,
} from '../../channels/workbuddy-shared/disguise.js';
import {
  decodeJwtUserId,
  resolveZCodeCodingKey,
  ZCODE_APP_VERSION,
  ZCODE_REGIONS,
} from '../../channels/zcode-shared/disguise.js';
import {
  decodeRaccoonJwtClaims,
  encryptRaccoonPhone,
  RACCOON_ORIGIN,
  stripBearerPrefix,
} from '../../channels/raccoon/index.js';
import {
  parseTraeExchangeResult,
  TRAE_CLIENT_UA,
  TRAE_DEVICE_BRAND,
  TRAE_DEVICE_NAME,
  TRAE_IDE_VERSION,
  TRAE_OS_VERSION,
  TRAE_PLUGIN_VERSION,
  TRAE_SOLO_CLIENT_ID,
} from '../../channels/trae/index.js';
import {
  extractModelScopeIdentity,
  isModelScopeEnvelopeFailed,
  MODELSCOPE_SITES,
} from '../../channels/modelscope-shared/core.js';

export interface RemoteLoginStartInput {
  channelId: ChannelId;
  mode?: 'poll' | 'paste_callback' | 'phone' | 'token';
  proxyMode: ProxyMode;
  proxyId: string | null;
  accountName?: string;
  phone?: string;
  password?: string;
  accessToken?: string;
  refreshToken?: string;
  jwt?: string;
  apiKey?: string;
  uid?: string;
}

export interface BatchTokenReportItem {
  tokenMasked: string;
  ok: boolean;
  accountId?: string;
  accountName?: string;
  error?: string;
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
  batchReport?: BatchTokenReportItem[];
  createdAt: number;
  expiresAt: number;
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

const WB_ANONYMOUS_HEADERS = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'X-No-Authorization': 'true',
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
};

const TRAE_CN_DEFAULT_ORIGINS = [
  'https://api.trae.cn',
  'https://api.trae.com.cn',
  'https://www.trae.cn',
];

function isAllowedTraeLoginHost(rawHost: string): boolean {
  try {
    const normalized = /^https?:\/\//i.test(rawHost) ? rawHost : `https://${rawHost}`;
    const u = new URL(normalized);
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

function normalizeTraeHost(rawHost: string): string {
  const s = rawHost.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

function buildTraeExchangeCandidateUrls(loginHost: string): string[] {
  const origins: string[] = ['https://api.trae.cn', 'https://api.trae.com.cn'];
  if (loginHost && isAllowedTraeLoginHost(loginHost)) {
    const norm = normalizeTraeHost(loginHost);
    origins.push(norm);
    try {
      const u = new URL(norm);
      if (u.hostname.startsWith('www.')) {
        origins.push(`${u.protocol}//api.${u.hostname.slice(4)}`);
      }
    } catch {
      // ignore
    }
  }
  origins.push(...TRAE_CN_DEFAULT_ORIGINS);
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const o of origins) {
    const clean = o.replace(/\/+$/, '');
    if (!seen.has(clean)) {
      seen.add(clean);
      urls.push(`${clean}/trae/api/v3/oauth/ExchangeToken`);
    }
  }
  return urls;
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

function goQueryEscape(v: string): string {
  return encodeURIComponent(v)
    .replace(/%20/g, '+')
    .replace(/\*/g, '%2A');
}

function applyZCodeInterstitial(region: 'cn' | 'intl', authorizeUrl: string): string {
  const zcodeOrigin = ZCODE_REGIONS[region].zcodeOrigin;
  const interstitial = `${zcodeOrigin}/app/oauth/login?redirect=${encodeURIComponent('zcode://oauth/callback')}&app_version=${ZCODE_APP_VERSION}`;
  const paramName = region === 'cn' ? 'redirect' : 'redirect_uri';
  try {
    const u = new URL(authorizeUrl);
    u.searchParams.delete(paramName);
    u.searchParams.set(paramName, interstitial);
    return u.toString();
  } catch {
    const sep = authorizeUrl.includes('?') ? '&' : '?';
    return `${authorizeUrl}${sep}${paramName}=${encodeURIComponent(interstitial)}`;
  }
}

function extractTraeHostFromGuidance(data: any): string | null {
  const layers = [
    data,
    data?.Result,
    data?.result,
    data?.data,
    data?.data?.Result,
    data?.data?.result,
  ];
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const k of ['LoginHost', 'loginHost', 'LoginURL', 'loginUrl', 'login_url']) {
      const v = layer[k];
      if (typeof v === 'string' && v.trim() && isAllowedTraeLoginHost(v.trim())) {
        return normalizeTraeHost(v.trim());
      }
    }
  }
  return null;
}

function findAuthCodeInObject(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as Record<string, unknown>;
  for (const k of ['authCode', 'auth_code', 'AuthCode', 'AuthCodeToken', 'code']) {
    if (typeof rec[k] === 'string' && String(rec[k]).trim()) {
      return String(rec[k]).trim();
    }
  }
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object') {
      const nested = findAuthCodeInObject(v);
      if (nested) return nested;
    }
  }
  return '';
}

function maskTokenShort(tok: string): string {
  return tok.length <= 10 ? '****' : `${tok.slice(0, 6)}...${tok.slice(-4)}`;
}

export class RemoteLoginManager {
  private readonly sessions = new Map<string, RemoteLoginSession>();

  constructor(
    private readonly transport: AccountTransport,
    private readonly accountRepo: AccountRepo,
    private readonly proxyRepo: ProxyRepo
  ) {}

  private resolveProxyStrict(_channelId: ChannelId, proxyMode: ProxyMode, proxyId: string | null): ProxyRecord | null {
    if (proxyMode === 'direct') return null;
    if (!proxyId) {
      throw new Error('已选择代理模式，请先在登录弹窗中指定一个代理节点（禁止裸连）');
    }
    const px = this.proxyRepo.getById(proxyId);
    if (!px) {
      throw new Error(`全局代理池中找不到指定的代理节点 (${proxyId})，已阻断远程登录`);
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

  private handleDirectTokenMode(
    input: RemoteLoginStartInput,
    loginId: string,
    defaultName: string,
    now: number,
    expiresAt: number
  ): Omit<RemoteLoginSession, '_internal'> & { account: AccountRecord } {
    const rawToken = (input.accessToken || input.apiKey || input.jwt || '').trim();
    if (!rawToken) {
      throw new Error('请输入有效的访问令牌 / API Key / JWT');
    }

    let credentials: Record<string, unknown> = {};
    let maxConcurrency = 2;
    let derivedName = (input.accountName || '').trim() || defaultName;

    if (input.channelId === 'workbuddy-cn' || input.channelId === 'workbuddy-intl') {
      const cleanTok = stripBearerPrefix(rawToken);
      const jwtMeta = decodeWorkBuddyJwtMeta(cleanTok);
      credentials = {
        accessToken: cleanTok,
        refreshToken: (input.refreshToken || '').trim(),
        uid: (input.uid || jwtMeta.uid || '').trim(),
        endpoint: input.channelId === 'workbuddy-cn' ? WB_CN_CHAT_ORIGIN : WB_INTL_ORIGIN,
        domain: input.channelId === 'workbuddy-cn' ? 'copilot.tencent.com' : 'www.workbuddy.ai',
      };
      if (!input.accountName?.trim() && jwtMeta.nickname) {
        derivedName = jwtMeta.nickname;
      }
    } else if (input.channelId === 'zcode-cn' || input.channelId === 'zcode-intl') {
      const looksJwt = rawToken.split('.').length === 3;
      const jwt = (input.jwt || (looksJwt ? rawToken : '')).trim();
      const apiKey = (input.apiKey || (!looksJwt ? rawToken : '')).trim();
      const userId = jwt ? decodeJwtUserId(jwt) || '' : '';
      credentials = {
        apiKey,
        jwt,
        userId,
        zcodePlan: apiKey ? 'coding-plan' : 'start-plan',
      };
      maxConcurrency = 3;
    } else if (input.channelId === 'trae') {
      const cleanTok = rawToken.replace(/^Cloud-IDE-JWT\s+/i, '').trim();
      credentials = {
        accessToken: cleanTok,
        refreshToken: (input.refreshToken || '').trim(),
        uid: (input.uid || '').trim(),
        authClientId: TRAE_SOLO_CLIENT_ID,
      };
      maxConcurrency = 8;
    } else if (input.channelId === 'raccoon') {
      const cleanTok = stripBearerPrefix(rawToken);
      const claims = decodeRaccoonJwtClaims(cleanTok);
      credentials = {
        accessToken: cleanTok,
        refreshToken: stripBearerPrefix(input.refreshToken || ''),
        ...(claims.userId ? { userId: claims.userId } : {}),
        ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
      };
      if (!input.accountName?.trim() && claims.displayName) {
        derivedName = claims.displayName;
      }
    }

    const account = this.accountRepo.create(input.channelId, {
      name: derivedName,
      proxyMode: input.proxyMode,
      proxyId: input.proxyId,
      maxConcurrency,
      credentials,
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
      hint: '令牌凭证已绑定所选代理直接入库',
      accountId: account.id,
      createdAt: now,
      expiresAt,
    };
    this.sessions.set(loginId, session);
    return { ...this.publicSession(session), account };
  }

  async start(input: RemoteLoginStartInput): Promise<
    Omit<RemoteLoginSession, '_internal'> & {
      account?: AccountRecord;
      accounts?: AccountRecord[];
    }
  > {
    const proxy = this.resolveProxyStrict(input.channelId, input.proxyMode, input.proxyId);
    const loginId = `login-${input.channelId}-${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const expiresAt = now + 5 * 60_000;
    const defaultName = (input.accountName || '').trim() || `${input.channelId}-${crypto.randomBytes(3).toString('hex')}`;

    // 0. Fix P0 defect: honor mode === 'token' for ALL 6 non-ModelScope channels!
    if (
      input.mode === 'token' &&
      input.channelId !== 'modelscope-cn' &&
      input.channelId !== 'modelscope-intl'
    ) {
      return this.handleDirectTokenMode(input, loginId, defaultName, now, expiresAt);
    }

    // 1. WorkBuddy CN / Intl: Cloud OAuth State Polling (CN hits copilot.tencent.com + platform=workbuddy!)
    if (input.channelId === 'workbuddy-cn' || input.channelId === 'workbuddy-intl') {
      const endpoint = input.channelId === 'workbuddy-cn' ? WB_CN_CHAT_ORIGIN : WB_INTL_ORIGIN;
      const platform = input.channelId === 'workbuddy-cn' ? 'workbuddy' : 'workbuddy-ai';
      const initRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
        input.proxyMode,
        proxy,
        {
          method: 'POST',
          url: `${endpoint}/v2/plugin/auth/state?platform=${platform}`,
          headers: WB_ANONYMOUS_HEADERS,
          body: {},
          timeoutMs: 30_000,
        }
      );
      const data = initRes.data?.data ?? initRes.data ?? {};
      const state = String(data.state || data.authState || '');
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
        hint: '请在本地浏览器打开上方授权链接完成登录，Linux 服务器正通过所选代理自动轮询取证并获取真实 UID…',
        createdAt: now,
        expiresAt,
        _internal: { endpoint },
      };
      this.sessions.set(loginId, session);
      this.startWorkBuddyPolling(session, proxy);
      return this.publicSession(session);
    }

    // 2. ZCode CN / Intl: Cloud CLI OAuth Polling on https://zcode.z.ai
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
          timeoutMs: 15_000,
        }
      );
      const data = initRes.data?.data ?? {};
      const flowId = String(data.flow_id || '');
      const rawAuthUrl = String(data.authorize_url || '');
      if (!flowId || !rawAuthUrl) {
        throw new Error(`ZCode ${cfg.label}发起远程登录失败 (HTTP ${initRes.status}): ${initRes.rawText.slice(0, 160)}`);
      }
      const authUrl = applyZCodeInterstitial(region, rawAuthUrl);
      const pollSec = Math.max(1, Number(data.poll_interval_sec || 3));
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
        hint: '请在本地浏览器打开授权链接完成登录（已自动补齐云端中转页），Linux 服务器正通过所选代理轮询换取 coding_key + JWT…',
        createdAt: now,
        expiresAt,
        _internal: { pollToken, flowId },
      };
      this.sessions.set(loginId, session);
      this.startZCodePolling(session, region, pollSec * 1000, proxy);
      return this.publicSession(session);
    }

    // 3. Trae: Exact 22-param PKCE Authorization URL + 3-origin GetLoginGuidance + EC P-256
    if (input.channelId === 'trae') {
      const pkce = generatePkcePair();
      const keyPair = generateEcP256KeyPair();
      const deviceId = randomDigits(16);
      const machineId = crypto.randomUUID();
      const virtualPort = 32000 + crypto.randomInt(0, 28000);
      const callbackUrl = `http://127.0.0.1:${virtualPort}/authorize`;

      let loginHost = 'https://api.trae.cn';
      for (const origin of TRAE_CN_DEFAULT_ORIGINS) {
        try {
          const guidanceRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
            input.proxyMode,
            proxy,
            {
              method: 'POST',
              url: `${origin}/cloudide/api/v3/trae/GetLoginGuidance`,
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'User-Agent': 'Trae/1.0.0 antigravity-cockpit-tools',
              },
              body: { loginTraceID: '', login_trace_id: '' },
              timeoutMs: 5_000,
            }
          );
          const resolved = extractTraeHostFromGuidance(guidanceRes.data);
          if (resolved) {
            loginHost = resolved;
            break;
          }
        } catch (err: any) {
          if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
            throw err;
          }
        }
      }

      const loginTraceId = crypto.randomUUID();
      const qsParts = [
        'login_version=1',
        'auth_from=solo',
        'login_channel=native_ide',
        `plugin_version=${goQueryEscape(TRAE_PLUGIN_VERSION)}`,
        'auth_type=local',
        `client_id=${TRAE_SOLO_CLIENT_ID}`,
        'redirect=0',
        `login_trace_id=${goQueryEscape(loginTraceId)}`,
        `auth_callback_url=${callbackUrl}`, // MUST stay unencoded for official frontend regex
        `machine_id=${goQueryEscape(machineId)}`,
        `device_id=${goQueryEscape(deviceId)}`,
        `x_device_id=${goQueryEscape(deviceId)}`,
        `x_machine_id=${goQueryEscape(machineId)}`,
        `x_device_brand=${goQueryEscape(TRAE_DEVICE_BRAND)}`,
        `x_device_type=${goQueryEscape('windows')}`,
        `x_os_version=${goQueryEscape(TRAE_OS_VERSION)}`,
        `x_env=${goQueryEscape('prod')}`,
        `x_app_version=${goQueryEscape(TRAE_IDE_VERSION)}`,
        `x_app_type=${goQueryEscape('trae')}`,
        `code_challenge=${goQueryEscape(pkce.challenge)}`,
        'code_challenge_method=S256',
        'hide_saas_login=true',
      ];
      const authUrl = `${loginHost}/authorization?${qsParts.join('&')}`;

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

    // 4. Raccoon: Phone+Password AES-128-CFB Direct Login OR OAuth Callback Paste (fake SMS code removed)
    if (input.channelId === 'raccoon') {
      if (input.mode === 'phone') {
        const phone = (input.phone || '').trim();
        const password = (input.password || '').trim();
        if (!phone || !password) {
          throw new Error('请输入小浣熊手机号与密码');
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
            body: { phone: encryptedPhone, password, login_type: 'password' },
            timeoutMs: 20_000,
          }
        );
        const d = loginRes.data?.data ?? {};
        const accessToken = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
        if (!accessToken) {
          throw new Error(`小浣熊直登失败 (HTTP ${loginRes.status}): ${loginRes.data?.msg || loginRes.data?.message || loginRes.rawText.slice(0, 160)}`);
        }
        const claims = decodeRaccoonJwtClaims(accessToken);
        const account = this.accountRepo.create('raccoon', {
          name: (input.accountName || '').trim() || claims.displayName || `小浣熊-${phone.slice(-4)}`,
          proxyMode: input.proxyMode,
          proxyId: input.proxyId,
          credentials: {
            accessToken,
            refreshToken: stripBearerPrefix(String(d.refresh_token || d.refreshToken || '')),
            phone,
            ...(claims.userId ? { userId: claims.userId } : {}),
            ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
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

    // 5. ModelScope CN / Intl: Batch multi-line ms- Token Probe via Cookie: m_session_id=<token>
    if (input.channelId === 'modelscope-cn' || input.channelId === 'modelscope-intl') {
      const region = input.channelId === 'modelscope-cn' ? 'cn' : 'intl';
      const site = MODELSCOPE_SITES[region];
      const rawTokens = (input.accessToken || '')
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const uniqueTokens = Array.from(new Set(rawTokens));
      if (uniqueTokens.length === 0) {
        throw new Error(`请输入至少一条 ${site.name} 的 ms- 令牌`);
      }

      const batchReport: BatchTokenReportItem[] = [];
      const accounts: AccountRecord[] = [];

      for (let idx = 0; idx < uniqueTokens.length; idx++) {
        const token = uniqueTokens[idx];
        const masked = maskTokenShort(token);
        try {
          const cookieHeaders = {
            Accept: 'application/json',
            Cookie: `m_session_id=${token}`,
            Origin: site.webOrigin,
            Referer: `${site.webOrigin}/`,
          };
          const probeRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
            input.proxyMode,
            proxy,
            {
              method: 'GET',
              url: `${site.webOrigin}/api/v1/users/login/info`,
              headers: cookieHeaders,
              timeoutMs: 20_000,
            }
          );
          if (probeRes.status === 401 || probeRes.status === 403 || isModelScopeEnvelopeFailed(probeRes.data)) {
            throw new Error(
              `HTTP ${probeRes.status}: ${probeRes.data?.Message || probeRes.data?.message || '令牌无效或不属于 ' + site.badge}`
            );
          }
          const { havanaId, displayName } = extractModelScopeIdentity(probeRes.data);
          if (!havanaId) {
            throw new Error('探活响应缺少 HavanaId，请确认令牌有效');
          }

          // Best-effort Magicubes balance read
          let moli: number | null = null;
          try {
            const bRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
              input.proxyMode,
              proxy,
              {
                method: 'GET',
                url: `${site.webOrigin}/openapi/v1/magicubes/balance`,
                headers: cookieHeaders,
                timeoutMs: 12_000,
              }
            );
            const bd = bRes.data?.Data ?? bRes.data?.data ?? {};
            if (bd.available_balance != null && Number.isFinite(Number(bd.available_balance))) {
              moli = Number(bd.available_balance);
            }
          } catch {
            // best effort
          }

          const targetId = `${input.channelId}-${havanaId}`;
          const existingAcc = this.accountRepo.getById(input.channelId, targetId);
          const baseCustomName = (input.accountName || '').trim();
          const finalName =
            baseCustomName && uniqueTokens.length === 1
              ? baseCustomName
              : baseCustomName
              ? `${baseCustomName}-${idx + 1}`
              : displayName || `${site.shortName}-${havanaId.slice(-6)}`;

          const account = existingAcc
            ? this.accountRepo.update(input.channelId, existingAcc.id, {
                name: baseCustomName ? finalName : displayName || existingAcc.name,
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                remainCredits: moli !== null ? moli : existingAcc.remainCredits,
                credentials: { ...existingAcc.credentials, accessToken: token, userId: havanaId },
              })!
            : this.accountRepo.create(input.channelId, {
                id: targetId,
                name: finalName,
                proxyMode: input.proxyMode,
                proxyId: input.proxyId,
                remainCredits: moli,
                credentials: { accessToken: token, userId: havanaId },
              });
          accounts.push(account);
          batchReport.push({
            tokenMasked: masked,
            ok: true,
            accountId: account.id,
            accountName: account.name,
          });
        } catch (err: any) {
          if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
            throw err;
          }
          batchReport.push({
            tokenMasked: masked,
            ok: false,
            error: err?.message || String(err),
          });
        }
      }

      if (accounts.length === 0) {
        const firstErr = batchReport[0]?.error || '探活失败';
        throw new Error(`ms- 令牌探活全部失败 (${batchReport.length} 条): ${firstErr}`);
      }

      const okCount = accounts.length;
      const failCount = batchReport.length - okCount;
      const session: RemoteLoginSession = {
        loginId,
        channelId: input.channelId,
        mode: 'token',
        proxyMode: input.proxyMode,
        proxyId: input.proxyId,
        accountName: accounts[0].name,
        status: 'completed',
        state: loginId,
        hint:
          uniqueTokens.length > 1
            ? `批量探活完成：成功 ${okCount} 条${failCount > 0 ? `，失败 ${failCount} 条` : ''}（已按 HavanaId 去重）`
            : 'ms- 令牌已走所选代理探活入库',
        accountId: accounts[0].id,
        batchReport,
        createdAt: now,
        expiresAt,
      };
      this.sessions.set(loginId, session);
      return { ...this.publicSession(session), account: accounts[0], accounts };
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
        const parsed = trimmed.includes('://')
          ? new URL(trimmed)
          : new URL(`http://127.0.0.1/authorize?${trimmed.replace(/^\?/, '')}`);
        queryParams = parsed.searchParams;
      } catch {
        throw new Error('Trae 回调地址格式无法解析，请粘贴包含 authCode=... 的完整网址');
      }
      const errParam =
        queryParams.get('error') ||
        queryParams.get('error_code') ||
        queryParams.get('err') ||
        queryParams.get('errorCode') ||
        queryParams.get('errorMsg') ||
        '';
      if (errParam || queryParams.get('isRedirect') === 'false') {
        session.status = 'failed';
        session.error = errParam || '上游拒绝重定向 (isRedirect=false)';
        session._internal = undefined;
        throw new Error(`Trae 上游返回登录错误: ${session.error}`);
      }

      let authCode = (
        queryParams.get('authCode') ||
        queryParams.get('auth_code') ||
        queryParams.get('AuthCode') ||
        queryParams.get('authorization_code') ||
        queryParams.get('code') ||
        ''
      ).trim();
      if (!authCode) {
        const infoRaw =
          queryParams.get('authCodeInfo') ||
          queryParams.get('auth_code_info') ||
          queryParams.get('AuthCodeInfo') ||
          '';
        if (infoRaw) {
          try {
            authCode = findAuthCodeInObject(JSON.parse(infoRaw));
          } catch {
            // ignore
          }
        }
      }
      const directRefresh = (
        queryParams.get('refreshToken') ||
        queryParams.get('refresh_token') ||
        queryParams.get('RefreshToken') ||
        queryParams.get('refresh-token') ||
        ''
      ).trim();
      const rawLoginHost = (
        queryParams.get('loginHost') ||
        queryParams.get('login_host') ||
        queryParams.get('LoginHost') ||
        queryParams.get('host') ||
        queryParams.get('consoleHost') ||
        ''
      ).trim();
      if (rawLoginHost && !isAllowedTraeLoginHost(rawLoginHost)) {
        throw new Error(`回调参数中的 loginHost 不受信任 (${rawLoginHost})，已拦截潜在 SSRF`);
      }
      const loginHost = rawLoginHost
        ? normalizeTraeHost(rawLoginHost)
        : (session._internal?.loginHost || 'https://api.trae.cn').replace(/\/+$/, '');
      if (!authCode && !directRefresh) {
        throw new Error('粘贴的回调地址中既没有 authCode 也没有 refreshToken');
      }

      let accessToken = directRefresh;
      let refreshToken = directRefresh;
      let expiresAt: number | undefined;
      let authClientId = TRAE_SOLO_CLIENT_ID;
      let uid = '';
      let screenName = '';

      if (authCode) {
        const candidateUrls = buildTraeExchangeCandidateUrls(loginHost);
        let lastErr = '';
        let exchanged = false;

        for (const exUrl of candidateUrls) {
          try {
            const exRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
              session.proxyMode,
              proxy,
              {
                method: 'POST',
                url: exUrl,
                headers: {
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                  'x-cloudide-token': '',
                  'User-Agent': 'Trae/1.0.0 antigravity-cockpit-tools',
                },
                body: {
                  ClientID: TRAE_SOLO_CLIENT_ID,
                  AuthCode: authCode,
                  CodeVerifier: session._internal?.codeVerifier || '',
                  IDEVersion: TRAE_IDE_VERSION,
                  DeviceInfo: {
                    DeviceID: session._internal?.deviceId || '',
                    MachineID: session._internal?.machineId || '',
                    PlatformCode: 'SOLO_PC',
                    DeviceType: 'PC',
                    DeviceName: TRAE_DEVICE_NAME,
                    DeviceModel: TRAE_DEVICE_BRAND,
                    ClientVersion: TRAE_IDE_VERSION,
                    DevicePublicKey: session._internal?.devicePublicKey || '',
                    DeviceBrand: 'Microsoft',
                    DeviceCPU: '',
                    OSInfo: 'windows',
                    OSVersion: TRAE_OS_VERSION,
                  },
                },
                timeoutMs: 20_000,
              }
            );
            const parsed = parseTraeExchangeResult(exRes.data);
            if (exRes.status >= 200 && exRes.status < 300 && parsed.accessToken) {
              accessToken = parsed.accessToken;
              refreshToken = parsed.refreshToken || refreshToken;
              expiresAt = parsed.expiresAt;
              if (parsed.authClientId) authClientId = parsed.authClientId;
              exchanged = true;
              break;
            }
            lastErr = `HTTP ${exRes.status}: ${exRes.rawText.slice(0, 140)}`;
          } catch (err: any) {
            if (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError') {
              throw err;
            }
            lastErr = err?.message || String(err);
          }
        }
        if (!exchanged) {
          throw new Error(`Trae 三源回退换证均失败: ${lastErr}`);
        }

        // Best-effort GetUserInfo to capture real UID & nickname
        try {
          const uiRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
            session.proxyMode,
            proxy,
            {
              method: 'POST',
              url: `${loginHost}/cloudide/api/v3/trae/GetUserInfo`,
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Cloudide-Token': accessToken,
                'User-Agent': TRAE_CLIENT_UA,
              },
              body: { ReqSource: 'IDE', IDEVersion: TRAE_IDE_VERSION },
              timeoutMs: 10_000,
            }
          );
          const ur = uiRes.data?.Result ?? uiRes.data?.result ?? uiRes.data ?? {};
          uid = String(ur.UserID || ur.userId || ur.uid || '').trim();
          screenName = String(ur.ScreenName || ur.Nickname || ur.Name || '').trim();
        } catch {
          // best effort
        }
      }

      const account = this.accountRepo.create('trae', {
        name: session.accountName.startsWith('trae-') && screenName ? screenName : session.accountName,
        proxyMode: session.proxyMode,
        proxyId: session.proxyId,
        maxConcurrency: 8,
        credentials: {
          accessToken,
          refreshToken,
          uid,
          authClientId,
          machineId: session._internal?.machineId || '',
          deviceId: session._internal?.deviceId || '',
          apiHost: loginHost,
          ...(expiresAt ? { expiresAt } : {}),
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
      const accessToken = stripBearerPrefix(String(d.access_token || d.accessToken || ''));
      if (!accessToken) {
        throw new Error(`小浣熊换证失败 (HTTP ${exRes.status}): ${exRes.rawText.slice(0, 160)}`);
      }
      const claims = decodeRaccoonJwtClaims(accessToken);
      const account = this.accountRepo.create('raccoon', {
        name: session.accountName.startsWith('raccoon-') && claims.displayName ? claims.displayName : session.accountName,
        proxyMode: session.proxyMode,
        proxyId: session.proxyId,
        credentials: {
          accessToken,
          refreshToken: stripBearerPrefix(String(d.refresh_token || d.refreshToken || '')),
          userId: String(d.user_id || d.userId || claims.userId || ''),
          ...(claims.expiresAt ? { expiresAt: claims.expiresAt } : {}),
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
    const endpointHost = (() => {
      try {
        return new URL(endpoint).host;
      } catch {
        return session.channelId === 'workbuddy-intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com';
      }
    })();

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
            headers: WB_ANONYMOUS_HEADERS,
            timeoutMs: 15_000,
          }
        );
        if (session.status !== 'pending') return;
        const code = Number(pollRes.data?.code ?? 0);
        if (code === 11217) return; // RetryFetchToken
        const d = pollRes.data?.data ?? pollRes.data ?? {};
        const accessToken = String(d.accessToken || d.access_token || '').trim();
        if (!accessToken) return;

        this.stopTimer(session);
        const domain = String(d.domain || '').trim() || endpointHost;
        let uid = String(d.uid || d.userId || '').trim();
        let nickname = '';
        let enterpriseId = '';

        // 1. Primary: GET /v2/plugin/login/account?state=... (handles retryCode 12151 gracefully)
        try {
          const accRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
            session.proxyMode,
            proxy,
            {
              method: 'GET',
              url: `${endpoint}/v2/plugin/login/account?state=${encodeURIComponent(session.state)}`,
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${accessToken}`,
                'X-Domain': domain,
                'X-No-User-Id': 'true',
                'X-No-Enterprise-Id': 'true',
                'X-No-Department-Info': 'true',
              },
              timeoutMs: 15_000,
            }
          );
          if (accRes.status >= 200 && accRes.status < 300 && Number(accRes.data?.code ?? 0) === 0) {
            const ad = accRes.data?.data ?? {};
            if (ad.uid) uid = String(ad.uid).trim();
            if (ad.nickname) nickname = String(ad.nickname).trim();
            if (ad.enterpriseId) enterpriseId = String(ad.enterpriseId).trim();
          }
        } catch {
          // Fall through to /accounts & JWT fallback
        }

        // 2. Secondary: GET /v2/plugin/accounts
        if (!uid) {
          try {
            const listRes = await this.transport.requestWithExplicitProxy<Record<string, any>>(
              session.proxyMode,
              proxy,
              {
                method: 'GET',
                url: `${endpoint}/v2/plugin/accounts`,
                headers: {
                  Accept: 'application/json',
                  Authorization: `Bearer ${accessToken}`,
                  'X-Domain': domain,
                },
                timeoutMs: 15_000,
              }
            );
            const accs: Record<string, any>[] = Array.isArray(listRes.data?.data?.accounts)
              ? listRes.data.data.accounts
              : [];
            const chosen = accs.find((a) => a.lastLogin != null) ?? accs[0];
            if (chosen?.uid) uid = String(chosen.uid).trim();
            if (!nickname && chosen?.nickname) nickname = String(chosen.nickname).trim();
            if (!enterpriseId && chosen?.enterpriseId) enterpriseId = String(chosen.enterpriseId).trim();
          } catch {
            // Fall through to JWT offline decode
          }
        }

        // 3. Tertiary: offline JWT decode fallback
        const jwtMeta = decodeWorkBuddyJwtMeta(accessToken);
        if (!uid && jwtMeta.uid) uid = jwtMeta.uid;
        if (!nickname && jwtMeta.nickname) nickname = jwtMeta.nickname;

        const expiresAt =
          Number(d.expiresAt || 0) ||
          (Number(d.expiresIn || 0) > 0 ? Date.now() + Number(d.expiresIn) * 1000 : undefined);
        const refreshExpiresAt =
          Number(d.refreshExpiresAt || 0) ||
          (Number(d.refreshExpiresIn || 0) > 0 ? Date.now() + Number(d.refreshExpiresIn) * 1000 : undefined);

        session.status = 'completed';
        const account = this.accountRepo.create(session.channelId, {
          name: session.accountName.startsWith(session.channelId) && nickname ? nickname : session.accountName,
          proxyMode: session.proxyMode,
          proxyId: session.proxyId,
          credentials: {
            accessToken,
            refreshToken: String(d.refreshToken || d.refresh_token || ''),
            uid,
            domain,
            endpoint,
            ...(enterpriseId ? { enterpriseId } : {}),
            ...(expiresAt ? { expiresAt } : {}),
            ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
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
        if (pollRes.data?.code !== undefined && Number(pollRes.data.code) !== 0) {
          this.stopTimer(session);
          session.status = 'failed';
          session.error = String(pollRes.data?.msg || `code=${pollRes.data.code}`);
          session._internal = undefined;
          return;
        }
        const d = pollRes.data?.data ?? {};
        if (d.status === 'failed') {
          this.stopTimer(session);
          session.status = 'failed';
          session.error = String(d.error || 'ZCode 登录被取消或失败');
          session._internal = undefined;
          return;
        }
        if (d.status !== 'ready') return;

        this.stopTimer(session);
        const jwt = String(d.token || d.jwt || '').trim();
        const providerBlock = d[cfg.upstreamProvider] ?? {};
        const oauthAccessToken = String(providerBlock.access_token || '').trim();
        let apiKey = String(d.api_key || '').trim();

        // Exact 1:1 coding_key.rs exchange (Intl: POST /api/auth/z/login -> org/proj -> zcode-api-key -> copy secret)
        if (oauthAccessToken) {
          try {
            apiKey = await resolveZCodeCodingKey(
              this.transport,
              region,
              session.proxyMode,
              proxy,
              oauthAccessToken
            );
          } catch (err: any) {
            if (region === 'intl' && !jwt) {
              session.status = 'failed';
              session.error = err?.message || '换取 Z.AI coding_key 失败';
              session._internal = undefined;
              return;
            }
            if (!apiKey) apiKey = oauthAccessToken;
          }
        }

        const userId = String(d.user?.user_id || d.user?.id || decodeJwtUserId(jwt) || '').trim();
        const account = this.accountRepo.create(session.channelId, {
          name: session.accountName,
          proxyMode: session.proxyMode,
          proxyId: session.proxyId,
          maxConcurrency: 3,
          credentials: {
            apiKey,
            jwt,
            userId,
            oauthAccessToken,
            zcodePlan: apiKey ? 'coding-plan' : 'start-plan',
          },
          fingerprint: {
            deviceMid: crypto.randomUUID(),
          },
        });
        session.status = 'completed';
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
    }, Math.max(1500, intervalMs));
    session._internal!.timer = timer;
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      this.stopTimer(session);
      session._internal = undefined;
    }
    this.sessions.clear();
  }
}
