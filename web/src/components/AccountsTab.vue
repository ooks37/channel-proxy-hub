<script setup lang="ts">
import { ref, computed, onUnmounted } from 'vue';
import { apiFetch } from '../api/client';
import { copyToClipboard, formatExpiryCountdown, formatNumber } from '../utils/clipboard';
import { triggerAliyunCaptcha } from '../utils/aliyun-captcha';
import { triggerGeetest4Captcha } from '../utils/geetest-captcha';
import { triggerTencentCaptcha } from '../utils/tencent-captcha';
import Icon from './Icon.vue';

const props = defineProps<{ channelMeta: any; accounts: any[]; proxies: any[] }>();
const emit = defineEmits<{
  (e: 'refresh'): void;
  (e: 'notify', msg: string): void;
  (e: 'open-global-proxies'): void;
  (e: 'open-global-import'): void;
}>();

const searchQuery = ref('');
const statusFilter = ref<'all' | 'enabled' | 'disabled' | 'cooldown' | 'error' | 'bound' | 'direct'>('all');
const showRemoteLogin = ref(false);
const showManualAdd = ref(false);
const showEditModal = ref(false);
const quotaDrawerAccId = ref<string | null>(null);
const quotaDrawerAcc = computed(() =>
  quotaDrawerAccId.value ? props.accounts.find((a) => a.id === quotaDrawerAccId.value) || null : null
);
const refreshingAllQuotas = ref(false);
const fpModalAcc = ref<any>(null);
const errorModalAcc = ref<any>(null);

// Per-row busy set (never locks entire table on single-row operation)
const busyIds = ref<Set<string>>(new Set());
const selectedIds = ref<Set<string>>(new Set());
const batchProxyVal = ref('__direct__');

function setRowBusy(key: string, busy: boolean) {
  const next = new Set(busyIds.value);
  if (busy) next.add(key);
  else next.delete(key);
  busyIds.value = next;
}

function isRowBusy(accId: string, action?: string): boolean {
  if (action) return busyIds.value.has(`${accId}:${action}`);
  for (const k of busyIds.value) {
    if (k.startsWith(`${accId}:`)) return true;
  }
  return false;
}

const loginForm = ref({
  mode: props.channelMeta.loginModes?.[0]?.id || 'token',
  proxyMode: 'bound' as 'bound' | 'direct',
  proxyId: '',
  accountName: '',
  phone: '',
  password: '',
  smsCode: '',
  oauthVendor: 'zai' as 'zai' | 'google',
  deviceId: '',
  accessToken: '',
  refreshToken: '',
  jwt: '',
  apiKey: '',
  uid: '',
  sessionJson: '',
  language: '',
  idToken: '',
  accountId: '',
  projectId: '',
  clientId: '',
  clientSecret: '',
  endpoint: '',
  inviteRef: '',
  inviteCode: '',
  accessKey: '',
  secretKey: '',
  securityToken: '',
  cookieHeader: '',
  modelAppKey: '',
  modelAppSecret: '',
  baseUrl: '',
  upstreamProtocol: 'auto',
  appId: '',
  pin: '',
  workToken: '',
  webRefreshToken: '',
  quickProvider: 'social',
  region: '',
  tenantUrl: '',
  brmToken: '',
  profile: 'step_plan',
  profileArn: '',
  engineBaseUrl: 'http://127.0.0.1:18080/v1',
  maasBaseUrl: '',
  orgId: '',
  customHeaders: '',
  supportedModels: '',
});
const activeLoginSession = ref<any>(null);
const batchTokenReport = ref<any[]>([]);
const pastedCallbackUrl = ref('');
const loginBusy = ref(false);
const smsLoginId = ref('');
const smsSending = ref(false);
const smsCooldownSec = ref(0);
let smsCooldownTimer: ReturnType<typeof setInterval> | null = null;
const cloudBrowserAvailable = ref(false);
const useCloudBrowser = ref(true);
const confirmDirectRisk = ref(false);
const browserFrameDataUrl = ref('');
const browserCurrentUrl = ref('');
const browserTitle = ref('');
const browserConnected = ref(false);
const browserError = ref('');
const browserTextInput = ref('');
const browserViewportRef = ref<HTMLImageElement | null>(null);
const showExternalLinkFallback = ref(false);
let pollTimer: ReturnType<typeof setInterval> | null = null;
let browserEventSource: EventSource | null = null;
let isDragging = false;
let lastMoveSentAt = 0;
let inputChain: Promise<void> = Promise.resolve();
let pendingMoveCmd: Record<string, any> | null = null;

const isModelScopeChannel = computed(
  () => props.channelMeta.id === 'modelscope-cn' || props.channelMeta.id === 'modelscope-intl'
);
const isZCodeChannel = computed(
  () => props.channelMeta.id === 'zcode-cn' || props.channelMeta.id === 'zcode-intl'
);
const isRaccoonChannel = computed(() => props.channelMeta.id === 'raccoon');
const isLoomyChannel = computed(() => props.channelMeta.id === 'loomy');
const isPhanthyWorkChannel = computed(() => props.channelMeta.id === 'phanthy-work');
const isDoubaoChannel = computed(
  () => props.channelMeta.id === 'doubao' || props.channelMeta.id === 'doubao-work'
);
const isBohriumChannel = computed(() => props.channelMeta.id === 'bohrium');
const isAwsQuickChannel = computed(() => props.channelMeta.id === 'aws-quick');
const isAutoClawIntl = computed(() => props.channelMeta.id === 'autoclaw-intl');
const isAutoClawChannel = computed(
  () => props.channelMeta.id === 'autoclaw-cn' || props.channelMeta.id === 'autoclaw-intl'
);
const isBrowserLoginMode = computed(
  () =>
    loginForm.value.mode === 'poll' ||
    loginForm.value.mode === 'paste_callback' ||
    loginForm.value.mode === 'browser'
);
const isDirectHighRisk = computed(
  () =>
    loginForm.value.proxyMode === 'direct' &&
    loginForm.value.mode !== 'token' &&
    loginForm.value.mode !== 'engine'
);
const canStartRemoteLogin = computed(
  () => !loginBusy.value && (!isDirectHighRisk.value || confirmDirectRisk.value)
);
const showCloudBrowserPanel = computed(
  () => Boolean(activeLoginSession.value?.cloudBrowserActive)
);

const manualForm = ref({
  name: '',
  proxyMode: 'direct' as 'bound' | 'direct',
  proxyId: '',
  maxConcurrency: props.channelMeta.defaultMaxConcurrency || 2,
  priority: 100,
  credentials: {} as Record<string, string>,
});

const editForm = ref({
  id: '',
  name: '',
  enabled: true,
  proxyMode: 'direct' as 'bound' | 'direct',
  proxyId: '',
  maxConcurrency: 2,
  priority: 100,
  remainCredits: '' as string | number,
  nearestExpiryInput: '',
  credentialsSummary: {} as Record<string, string>,
  credentialsPatch: {} as Record<string, string>,
  clearCredentialKeys: [] as string[],
  lastError: null as string | null,
});

function isAccInCooldown(a: any): boolean {
  return (
    (Array.isArray(a.modelCooldowns) && a.modelCooldowns.length > 0) ||
    Boolean(a.cooldownUntil && a.cooldownUntil > Date.now())
  );
}

const filteredAccounts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.accounts.filter((a) => {
    if (statusFilter.value === 'enabled' && !a.enabled) return false;
    if (statusFilter.value === 'disabled' && a.enabled) return false;
    if (statusFilter.value === 'cooldown' && !isAccInCooldown(a)) return false;
    if (statusFilter.value === 'error' && !a.lastError) return false;
    if (statusFilter.value === 'bound' && a.proxyMode !== 'bound') return false;
    if (statusFilter.value === 'direct' && a.proxyMode !== 'direct') return false;
    if (!q) return true;
    return (
      String(a.name || '').toLowerCase().includes(q) ||
      String(a.id || '').toLowerCase().includes(q)
    );
  });
});

const allFilteredSelected = computed(
  () =>
    filteredAccounts.value.length > 0 &&
    filteredAccounts.value.every((a) => selectedIds.value.has(a.id))
);

function toggleSelectAll() {
  const next = new Set(selectedIds.value);
  if (allFilteredSelected.value) {
    for (const a of filteredAccounts.value) next.delete(a.id);
  } else {
    for (const a of filteredAccounts.value) next.add(a.id);
  }
  selectedIds.value = next;
}

function toggleSelectOne(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

const defaultCheckinActivityId = computed(
  () => props.channelMeta.activities?.find((a: any) => a.category === 'checkin')?.id || null
);
const defaultQuotaActivityId = computed(
  () => props.channelMeta.activities?.find((a: any) => a.category === 'quota')?.id || null
);

function stopBrowserStream() {
  if (browserEventSource) {
    browserEventSource.close();
    browserEventSource = null;
  }
  browserConnected.value = false;
  isDragging = false;
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (smsCooldownTimer) {
    clearInterval(smsCooldownTimer);
    smsCooldownTimer = null;
  }
  stopBrowserStream();
}

onUnmounted(stopPolling);

function openRemoteLogin() {
  stopPolling();
  activeLoginSession.value = null;
  batchTokenReport.value = [];
  pastedCallbackUrl.value = '';
  smsLoginId.value = '';
  smsCooldownSec.value = 0;
  confirmDirectRisk.value = false;
  browserFrameDataUrl.value = '';
  browserCurrentUrl.value = '';
  browserTitle.value = '';
  browserError.value = '';
  browserTextInput.value = '';
  showExternalLinkFallback.value = false;
  const defaultProxy = props.proxies[0]?.id || '';
  loginForm.value = {
    mode: props.channelMeta.loginModes?.[0]?.id || 'token',
    proxyMode: defaultProxy ? 'bound' : 'direct',
    proxyId: defaultProxy,
    accountName: '',
    phone: '',
    password: '',
    smsCode: '',
    oauthVendor: 'zai',
    deviceId: '',
    accessToken: '',
    refreshToken: '',
    jwt: '',
    apiKey: '',
    uid: '',
    sessionJson: '',
    language: '',
    idToken: '',
    accountId: '',
    projectId: '',
    clientId: '',
    clientSecret: '',
    endpoint: '',
    inviteRef: '',
    inviteCode: '',
    accessKey: '',
    secretKey: '',
    securityToken: '',
    cookieHeader: '',
    modelAppKey: '',
    modelAppSecret: '',
    baseUrl: '',
    upstreamProtocol: 'auto',
    appId: '',
    pin: '',
    workToken: '',
    webRefreshToken: '',
    quickProvider: 'social',
    region: '',
    tenantUrl: '',
    brmToken: '',
    profile: 'step_plan',
    profileArn: '',
    engineBaseUrl: 'http://127.0.0.1:18080/v1',
    maasBaseUrl: '',
    orgId: '',
    customHeaders: '',
    supportedModels: '',
  };
  showRemoteLogin.value = true;
  apiFetch(`/api/channels/${props.channelMeta.id}/login/capabilities`)
    .then((cap) => {
      cloudBrowserAvailable.value = Boolean(cap?.cloudBrowserAvailable);
      useCloudBrowser.value = cloudBrowserAvailable.value;
    })
    .catch(() => {
      cloudBrowserAvailable.value = false;
    });
}

function connectBrowserStream(loginId: string) {
  stopBrowserStream();
  browserError.value = '';
  const token = localStorage.getItem('cph_admin_token') || '';
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  const url = `/api/channels/${props.channelMeta.id}/login/${loginId}/browser/stream${qs}`;
  const es = new EventSource(url, { withCredentials: true });
  browserEventSource = es;

  es.onopen = () => {
    browserConnected.value = true;
    browserError.value = '';
  };

  es.addEventListener('frame', (ev: MessageEvent) => {
    try {
      const data = JSON.parse(ev.data);
      if (data?.data) {
        browserFrameDataUrl.value = `data:image/jpeg;base64,${data.data}`;
      }
      if (data?.url) browserCurrentUrl.value = data.url;
      if (data?.title) browserTitle.value = data.title;
      browserConnected.value = true;
    } catch {
      // ignore parse glitch
    }
  });

  es.addEventListener('status', (ev: MessageEvent) => {
    try {
      const s = JSON.parse(ev.data);
      if (!s) return;
      activeLoginSession.value = s;
      if (s.status === 'completed') {
        stopPolling();
        emit('notify', '云端同代理隔离登录成功，账号已绑定该代理入库');
        showRemoteLogin.value = false;
        emit('refresh');
      } else if (s.status === 'failed' || s.status === 'canceled') {
        stopPolling();
        browserError.value = s.error || '登录已中止';
        emit('notify', s.error || '登录已中止');
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('closed', () => {
    stopBrowserStream();
    if (activeLoginSession.value) {
      activeLoginSession.value = { ...activeLoginSession.value, cloudBrowserActive: false };
    }
  });

  es.onerror = () => {
    browserConnected.value = false;
  };
}

async function openCloudBrowserForSession() {
  const lid = activeLoginSession.value?.loginId;
  if (!lid) return;
  loginBusy.value = true;
  browserError.value = '';
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/login/${lid}/browser/open`, {
      method: 'POST',
      body: '{}',
    });
    if (res?.session) {
      activeLoginSession.value = res.session;
    } else if (activeLoginSession.value) {
      activeLoginSession.value = { ...activeLoginSession.value, cloudBrowserActive: true };
    }
    connectBrowserStream(lid);
    ensureSessionPolling(lid);
  } catch (err: any) {
    browserError.value = err.message || '启动云端隔离浏览器失败';
    emit('notify', browserError.value);
  } finally {
    loginBusy.value = false;
  }
}

function sendBrowserInput(cmd: Record<string, any>): Promise<void> {
  const lid = activeLoginSession.value?.loginId;
  if (!lid || !activeLoginSession.value?.cloudBrowserActive) return Promise.resolve();
  const channelId = props.channelMeta.id;
  if (cmd.type === 'mousemove') {
    const alreadyQueued = pendingMoveCmd !== null;
    pendingMoveCmd = cmd;
    if (alreadyQueued) return inputChain;
    inputChain = inputChain.then(async () => {
      const next = pendingMoveCmd;
      pendingMoveCmd = null;
      if (!next || !activeLoginSession.value?.cloudBrowserActive) return;
      try {
        await apiFetch(`/api/channels/${channelId}/login/${lid}/browser/input`, {
          method: 'POST',
          body: JSON.stringify(next),
        });
      } catch {
        // ignore transient move drop
      }
    });
    return inputChain;
  }
  inputChain = inputChain.then(async () => {
    if (!activeLoginSession.value?.cloudBrowserActive) return;
    try {
      await apiFetch(`/api/channels/${channelId}/login/${lid}/browser/input`, {
        method: 'POST',
        body: JSON.stringify(cmd),
      });
    } catch {
      // ignore transient input drop
    }
  });
  return inputChain;
}

function getViewportCoords(e: MouseEvent): { x: number; y: number } {
  const el = browserViewportRef.value;
  if (!el) return { x: 0, y: 0 };
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  // Account for object-fit: contain letterboxing inside the <img> box
  const scale = Math.min(rect.width / 1080, rect.height / 760);
  const renderW = 1080 * scale;
  const renderH = 760 * scale;
  const offsetX = (rect.width - renderW) / 2;
  const offsetY = (rect.height - renderH) / 2;
  const x = Math.round(((e.clientX - rect.left - offsetX) / renderW) * 1080);
  const y = Math.round(((e.clientY - rect.top - offsetY) / renderH) * 760);
  return {
    x: Math.max(0, Math.min(1080, x)),
    y: Math.max(0, Math.min(760, y)),
  };
}

function onViewportMouseDown(e: MouseEvent) {
  if (e.button !== 0) return;
  isDragging = true;
  const { x, y } = getViewportCoords(e);
  void sendBrowserInput({ type: 'mousedown', x, y, button: 'left' });
}

function onViewportMouseMove(e: MouseEvent) {
  if (!isDragging) return;
  const now = Date.now();
  if (now - lastMoveSentAt < 25) return;
  lastMoveSentAt = now;
  const { x, y } = getViewportCoords(e);
  void sendBrowserInput({ type: 'mousemove', x, y, button: 'left' });
}

function onViewportMouseUp(e: MouseEvent) {
  if (!isDragging) return;
  isDragging = false;
  const { x, y } = getViewportCoords(e);
  void sendBrowserInput({ type: 'mouseup', x, y, button: 'left' });
}

function onViewportWheel(e: WheelEvent) {
  const { x, y } = getViewportCoords(e);
  void sendBrowserInput({ type: 'wheel', x, y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) });
}

function onViewportKeyDown(e: KeyboardEvent) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const special = [
    'Backspace',
    'Tab',
    'Enter',
    'Escape',
    'ArrowLeft',
    'ArrowUp',
    'ArrowRight',
    'ArrowDown',
    'Delete',
    'Home',
    'End',
  ];
  if (special.includes(e.key)) {
    e.preventDefault();
    void sendBrowserInput({ type: 'key', key: e.key });
  } else if (e.key.length === 1) {
    e.preventDefault();
    void sendBrowserInput({ type: 'text', text: e.key });
  }
}

async function sendQuickBrowserText() {
  const txt = browserTextInput.value;
  if (!txt) return;
  browserTextInput.value = '';
  await sendBrowserInput({ type: 'text', text: txt });
}

function ensureSessionPolling(loginId: string) {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const st = await apiFetch(`/api/channels/${props.channelMeta.id}/login/status/${loginId}`);
      activeLoginSession.value = st.session;
      if (st.session.status === 'completed') {
        stopPolling();
        emit('notify', '远程云端登录成功，账号已绑定代理入库');
        showRemoteLogin.value = false;
        emit('refresh');
      } else if (st.session.status === 'failed' || st.session.status === 'canceled') {
        stopPolling();
        emit('notify', st.session.error || '登录已中止');
      }
    } catch {
      // ignore transient poll error
    }
  }, 2500);
}

async function closeRemoteLogin() {
  stopPolling();
  const lid = activeLoginSession.value?.loginId;
  if (lid && activeLoginSession.value?.status === 'pending') {
    try {
      await apiFetch(`/api/channels/${props.channelMeta.id}/login/cancel/${lid}`, {
        method: 'POST',
        body: '{}',
      });
    } catch {
      // ignore
    }
  }
  activeLoginSession.value = null;
  showRemoteLogin.value = false;
}

function openManualAdd() {
  const creds: Record<string, string> = {};
  for (const f of props.channelMeta.authFields || []) {
    creds[f.key] = f.default || '';
  }
  const defaultProxy = props.proxies[0]?.id || '';
  manualForm.value = {
    name: '',
    proxyMode: defaultProxy ? 'bound' : 'direct',
    proxyId: defaultProxy,
    maxConcurrency: props.channelMeta.defaultMaxConcurrency || 2,
    priority: 100,
    credentials: creds,
  };
  showManualAdd.value = true;
}

function openEditAccount(acc: any) {
  const patch: Record<string, string> = {};
  for (const f of props.channelMeta.authFields || []) {
    patch[f.key] = f.type === 'select' ? acc.credentialsSummary?.[f.key] || f.default || '' : '';
  }
  const expStr = acc.nearestExpiryAt
    ? new Date(acc.nearestExpiryAt + 8 * 3600_000).toISOString().slice(0, 16)
    : '';
  editForm.value = {
    id: acc.id,
    name: acc.name,
    enabled: Boolean(acc.enabled),
    proxyMode: acc.proxyMode || 'direct',
    proxyId: acc.proxyId || '',
    maxConcurrency: acc.maxConcurrency || 2,
    priority: acc.priority ?? 100,
    remainCredits: acc.remainCredits != null ? acc.remainCredits : '',
    nearestExpiryInput: expStr,
    credentialsSummary: { ...(acc.credentialsSummary || {}) },
    credentialsPatch: patch,
    clearCredentialKeys: [],
    lastError: acc.lastError || null,
  };
  showEditModal.value = true;
}

function toggleClearCredentialKey(key: string) {
  const idx = editForm.value.clearCredentialKeys.indexOf(key);
  if (idx >= 0) {
    editForm.value.clearCredentialKeys.splice(idx, 1);
  } else {
    editForm.value.clearCredentialKeys.push(key);
    editForm.value.credentialsPatch[key] = '';
  }
}

async function saveEditedAccount() {
  try {
    const nearestExpiryAt = editForm.value.nearestExpiryInput
      ? new Date(`${editForm.value.nearestExpiryInput}:00+08:00`).getTime()
      : null;
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${editForm.value.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: editForm.value.name.trim(),
        enabled: editForm.value.enabled,
        proxyMode: editForm.value.proxyMode,
        proxyId: editForm.value.proxyMode === 'bound' ? editForm.value.proxyId : null,
        maxConcurrency: Math.max(1, Number(editForm.value.maxConcurrency || 2)),
        priority: Number(editForm.value.priority ?? 100),
        remainCredits:
          editForm.value.remainCredits === '' || editForm.value.remainCredits === null
            ? null
            : Number(editForm.value.remainCredits),
        nearestExpiryAt,
        credentials: editForm.value.credentialsPatch,
        clearCredentialKeys: editForm.value.clearCredentialKeys,
        lastError: editForm.value.lastError,
      }),
    });
    showEditModal.value = false;
    emit('notify', '账号信息已保存');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function manualRefreshToken(accId: string) {
  setRowBusy(`${accId}:refresh`, true);
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${accId}/refresh-token`, {
      method: 'POST',
      body: '{}',
    });
    emit('notify', '令牌在线刷新成功');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    setRowBusy(`${accId}:refresh`, false);
  }
}

async function rotateAccountFingerprint(acc: any) {
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}/rotate-fingerprint`, {
      method: 'POST',
      body: '{}',
    });
    fpModalAcc.value = res.account;
    emit('notify', `账号 [${acc.name}] 设备指纹已重置轮换`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function runBatchAction(action: string, extra: Record<string, any> = {}) {
  const ids = Array.from(selectedIds.value);
  if (!ids.length) {
    emit('notify', '请先勾选要操作的账号');
    return;
  }
  if (action === 'delete' && !confirm(`确认批量删除已勾选的 ${ids.length} 个账号？`)) return;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/batch`, {
      method: 'POST',
      body: JSON.stringify({ accountIds: ids, action, ...extra }),
    });
    if (action === 'delete') selectedIds.value = new Set();
    emit('notify', `批量操作完成：共生效 ${res.affected} 个账号`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function runBatchSelectedActivity(activityId: string | null, label: string) {
  if (!activityId) return;
  const ids = Array.from(selectedIds.value);
  if (!ids.length) return;
  let okCount = 0;
  for (const id of ids) {
    setRowBusy(`${id}:${activityId}`, true);
    try {
      const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/${activityId}/run`, {
        method: 'POST',
        body: JSON.stringify({ accountId: id }),
      });
      if (res.result?.success) okCount++;
    } catch {
      // continue
    } finally {
      setRowBusy(`${id}:${activityId}`, false);
    }
  }
  emit('notify', `批量${label}完成：成功 ${okCount} / ${ids.length}`);
  emit('refresh');
}

async function sendAutoClawSmsCode() {
  if (!canStartRemoteLogin.value) return;
  if (!loginForm.value.phone.trim()) {
    emit('notify', '请先输入 11 位中国大陆手机号');
    return;
  }
  smsSending.value = true;
  try {
    let res: any;
    if (isRaccoonChannel.value) {
      const capCfg = await apiFetch('/api/channels/raccoon/login/captcha-config');
      emit('notify', '请在本机弹出的官方阿里云滑块中完成人机验证…');
      const verified = await triggerAliyunCaptcha({
        enabled: true,
        prefix: capCfg.prefix || 'hk1r5l',
        sceneId: capCfg.sceneId || '1pkmy0x3',
        region: capCfg.region || 'cn',
        verify: async (captchaVerifyParam: string) => {
          try {
            const sendRes = await apiFetch('/api/channels/raccoon/login/sms/send', {
              method: 'POST',
              body: JSON.stringify({
                proxyMode: loginForm.value.proxyMode,
                proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
                phone: loginForm.value.phone.trim(),
                nationCode: '86',
                captchaVerifyParam,
                accountName: loginForm.value.accountName.trim() || undefined,
                inviteCode: loginForm.value.inviteCode.trim() || undefined,
              }),
            });
            return { ok: true, result: sendRes };
          } catch (err: any) {
            if (err?.captchaFailed) {
              return { ok: false, captchaFailed: true, error: err.message };
            }
            return { ok: false, error: err?.message || '发送小浣熊短信验证码失败' };
          }
        },
      });
      res = verified.result;
    } else if (isLoomyChannel.value) {
      const capCfg = await apiFetch('/api/channels/loomy/login/captcha-config', {
        method: 'POST',
        body: JSON.stringify({
          proxyMode: loginForm.value.proxyMode,
          proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
        }),
      });
      emit('notify', '请在本机弹出的极验滑块中完成人机验证…');
      const captcha = await triggerGeetest4Captcha({
        captchaId: capCfg.captchaId,
        apiServers: capCfg.apiServers,
        staticServers: capCfg.staticServers,
      });
      res = await apiFetch('/api/channels/loomy/login/sms/send', {
        method: 'POST',
        body: JSON.stringify({
          proxyMode: loginForm.value.proxyMode,
          proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
          phone: loginForm.value.phone.trim(),
          captcha,
          accountName: loginForm.value.accountName.trim() || undefined,
          inviteCode: loginForm.value.inviteCode.trim() || undefined,
        }),
      });
    } else if (isPhanthyWorkChannel.value) {
      const capCfg = await apiFetch('/api/channels/phanthy-work/login/captcha-config', {
        method: 'POST',
        body: JSON.stringify({
          proxyMode: loginForm.value.proxyMode,
          proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
        }),
      });
      let captchaTicket = '';
      let captchaRandstr = '';
      if (capCfg?.enabled && capCfg?.captchaAppId) {
        emit('notify', '请在本机弹出的腾讯安全滑块中完成人机验证…');
        const cap = await triggerTencentCaptcha(capCfg.captchaAppId);
        captchaTicket = cap.ticket;
        captchaRandstr = cap.randstr;
      }
      res = await apiFetch('/api/channels/phanthy-work/login/sms/send', {
        method: 'POST',
        body: JSON.stringify({
          proxyMode: loginForm.value.proxyMode,
          proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
          phone: loginForm.value.phone.trim(),
          ...(captchaTicket ? { captchaTicket } : {}),
          ...(captchaRandstr ? { captchaRandstr } : {}),
          accountName: loginForm.value.accountName.trim() || undefined,
          inviteCode: loginForm.value.inviteCode.trim() || undefined,
        }),
      });
    } else {
      res = await apiFetch(`/api/channels/${props.channelMeta.id}/login/sms/send`, {
        method: 'POST',
        body: JSON.stringify({
          proxyMode: loginForm.value.proxyMode,
          proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
          phone: loginForm.value.phone.trim(),
          accountName: loginForm.value.accountName.trim() || undefined,
          inviteCode: loginForm.value.inviteCode.trim() || undefined,
        }),
      });
    }
    smsLoginId.value = res.loginId;
    emit('notify', `短信验证码已通过 ${res.exitLabel} 发送至 ${res.phoneMasked}`);
    smsCooldownSec.value = 60;
    if (smsCooldownTimer) clearInterval(smsCooldownTimer);
    smsCooldownTimer = setInterval(() => {
      if (smsCooldownSec.value > 0) smsCooldownSec.value--;
      if (smsCooldownSec.value <= 0 && smsCooldownTimer) {
        clearInterval(smsCooldownTimer);
        smsCooldownTimer = null;
      }
    }, 1000);
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    smsSending.value = false;
  }
}

async function verifyAutoClawSmsCode() {
  if (!smsLoginId.value) {
    emit('notify', '请先点击发送短信验证码');
    return;
  }
  if (!loginForm.value.smsCode.trim()) {
    emit('notify', '请输入 6 位短信验证码');
    return;
  }
  loginBusy.value = true;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/login/sms/verify`, {
      method: 'POST',
      body: JSON.stringify({
        loginId: smsLoginId.value,
        code: loginForm.value.smsCode.trim(),
        accountName: loginForm.value.accountName.trim() || undefined,
        inviteCode: loginForm.value.inviteCode.trim() || undefined,
      }),
    });
    emit('notify', `${props.channelMeta.name} 短信登录成功，账号已绑定代理入库`);
    stopPolling();
    showRemoteLogin.value = false;
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loginBusy.value = false;
  }
}

async function startRemoteLogin() {
  if (!canStartRemoteLogin.value) return;
  if (loginForm.value.mode === 'sms') {
    await verifyAutoClawSmsCode();
    return;
  }
  loginBusy.value = true;
  browserError.value = '';
  browserFrameDataUrl.value = '';
  browserCurrentUrl.value = '';
  showExternalLinkFallback.value = false;
  try {
    let captchaVerifyParam = '';
    if (isAutoClawIntl.value && loginForm.value.mode === 'paste_callback') {
      emit('notify', '正在拉取 AutoClaw 国际版风控滑块配置…');
      const capCfg = await apiFetch('/api/channels/autoclaw-intl/login/oauth-captcha-config', {
        method: 'POST',
        body: JSON.stringify({
          proxyMode: loginForm.value.proxyMode,
          proxyId: loginForm.value.proxyMode === 'bound' ? loginForm.value.proxyId : null,
        }),
      });
      if (!capCfg?.enabled || !capCfg?.prefix || !capCfg?.sceneId) {
        throw new Error('AutoClaw 国际版未返回有效的阿里云滑块配置，请稍后重试或改用手动 JWT');
      }
      emit('notify', '请在弹出的阿里云滑块中完成验证…');
      const verified = await triggerAliyunCaptcha({
        enabled: true,
        prefix: capCfg.prefix,
        sceneId: capCfg.sceneId,
        region: capCfg.region || 'ga',
      });
      captchaVerifyParam = verified.param;
    }

    const payload = {
      ...loginForm.value,
      ...(captchaVerifyParam ? { captchaVerifyParam } : {}),
      useCloudBrowser: Boolean(
        isBrowserLoginMode.value && cloudBrowserAvailable.value && useCloudBrowser.value
      ),
    };
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/login/start`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    activeLoginSession.value = res;
    if (res.status === 'completed') {
      if (Array.isArray(res.batchReport) && res.batchReport.length > 1) {
        batchTokenReport.value = res.batchReport;
        emit('notify', res.hint || '批量令牌探活入库完成');
        emit('refresh');
        return;
      }
      emit('notify', res.hint || '远程登录成功，账号已绑定代理入库');
      showRemoteLogin.value = false;
      emit('refresh');
      return;
    }
    if (res.cloudBrowserActive) {
      connectBrowserStream(res.loginId);
    }
    if (res.mode === 'poll' || res.mode === 'qr' || res.cloudBrowserActive) {
      ensureSessionPolling(res.loginId);
    }
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loginBusy.value = false;
  }
}

async function submitPastedCallback() {
  if (!activeLoginSession.value?.loginId || !pastedCallbackUrl.value.trim()) return;
  loginBusy.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/login/submit-callback`, {
      method: 'POST',
      body: JSON.stringify({
        loginId: activeLoginSession.value.loginId,
        callbackUrl: pastedCallbackUrl.value.trim(),
      }),
    });
    if (res?.session?.status === 'pending') {
      activeLoginSession.value = res.session;
      pastedCallbackUrl.value = '';
      emit('notify', res.session.hint || '已完成第 1 步回调，请继续打开更新后的授权链接完成登录');
      return;
    }
    emit('notify', '回调链接换证成功，账号已绑定代理入库');
    showRemoteLogin.value = false;
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loginBusy.value = false;
  }
}

async function createManualAccount() {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts`, {
      method: 'POST',
      body: JSON.stringify(manualForm.value),
    });
    showManualAdd.value = false;
    emit('notify', '账号已添加');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function onChangeProxyBinding(acc: any, value: string) {
  try {
    const proxyMode = value === '__direct__' ? 'direct' : 'bound';
    const proxyId = proxyMode === 'bound' ? value : null;
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ proxyMode, proxyId }),
    });
    emit('notify', `账号 ${acc.name} 全链路代理出口已更新`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function onChangeMaxConcurrency(acc: any, val: number) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ maxConcurrency: Math.max(1, val) }),
    });
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function quickRunAccountActivity(acc: any, activityId: string, label: string) {
  setRowBusy(`${acc.id}:${activityId}`, true);
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/${activityId}/run`, {
      method: 'POST',
      body: JSON.stringify({ accountId: acc.id }),
    });
    emit('notify', `[${acc.name}] ${label}：${res.result?.message || '完成'}`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', `[${acc.name}] ${label}失败：${err.message}`);
  } finally {
    setRowBusy(`${acc.id}:${activityId}`, false);
  }
}

async function refreshAllQuotas() {
  if (!defaultQuotaActivityId.value || props.accounts.length === 0) return;
  refreshingAllQuotas.value = true;
  try {
    const res = await apiFetch(
      `/api/channels/${props.channelMeta.id}/activities/${defaultQuotaActivityId.value}/run`,
      { method: 'POST', body: '{}' }
    );
    const list: any[] = res.results || [];
    const okCount = list.filter((r) => r.success).length;
    const failCount = list.length - okCount;
    emit(
      'notify',
      `全号积分/额度刷新完成：成功 ${okCount} 个${failCount > 0 ? `，失败 ${failCount} 个` : ''}`
    );
    emit('refresh');
  } catch (err: any) {
    emit('notify', `批量刷新额度失败：${err.message}`);
  } finally {
    refreshingAllQuotas.value = false;
  }
}

function getQuotaUnit(acc: any): string {
  const pkgUnit = acc?.quotaDetail?.packages?.find((p: any) => p?.unit)?.unit;
  return pkgUnit ? String(pkgUnit) : '积分';
}

function getQuotaRemainPct(acc: any): number | null {
  const total = Number(acc?.quotaDetail?.total ?? 0);
  const remain = Number(acc?.remainCredits ?? acc?.quotaDetail?.remain ?? NaN);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(remain)) return null;
  return Math.max(0, Math.min(100, Math.round((remain / total) * 100)));
}

async function toggleEnabled(acc: any) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !acc.enabled }),
    });
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function deleteAccount(acc: any) {
  if (!confirm(`确定删除账号 ${acc.name}？`)) return;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, { method: 'DELETE' });
    emit('notify', '账号已删除');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function copyText(text: string, label = '内容') {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制${label}` : '复制失败');
}

function fmtCooldownRemain(untilMs: number): string {
  const diffSec = Math.max(1, Math.ceil((untilMs - Date.now()) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  return `${Math.ceil(diffSec / 60)}m`;
}

function fmtTime(ms?: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

async function clearAccountCooldown(acc: any, model?: string) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}/clear-cooldown`, {
      method: 'POST',
      body: JSON.stringify(model ? { model } : {}),
    });
    emit('notify', model ? `已解冻 [${acc.name}] 模型 ${model}` : `已解冻 [${acc.name}] 全部冷却状态`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}
</script>

<template>
  <section class="panel">
    <div class="panel-header">
      <div>
        <div class="panel-title">{{ channelMeta.name }} 账号池与代理绑定</div>
        <div class="panel-subtitle">
          直接从「全局代理池」选择出口节点（无需重复录入），对话、签到与活动均严格走该代理，断连熔断不回退直连
        </div>
      </div>
      <div class="row" style="gap: 6px; flex-wrap: wrap">
        <button
          v-if="defaultQuotaActivityId && accounts.length > 0"
          class="btn success sm"
          :disabled="refreshingAllQuotas"
          @click="refreshAllQuotas"
        >
          <Icon name="refresh" :size="13" />
          {{ refreshingAllQuotas ? '正在刷新额度...' : '刷新全号积分/额度' }}
        </button>
        <button class="btn sm" @click="emit('open-global-proxies')">
          <Icon name="shield" :size="13" />
          全局代理池 ({{ proxies.length }})
        </button>
        <button class="btn sm" @click="openManualAdd">
          <Icon name="plus" :size="13" />
          手动录入
        </button>
        <button class="btn primary sm" @click="openRemoteLogin">
          <Icon name="globe" :size="13" />
          Linux 远程登录
        </button>
      </div>
    </div>

    <div class="toolbar" style="flex-wrap: wrap; gap: 8px">
      <div class="segmented" role="tablist" aria-label="账号筛选">
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'all' }" @click="statusFilter = 'all'">
          <span>全部</span>
          <span class="seg-count">{{ accounts.length }}</span>
        </button>
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'enabled' }" @click="statusFilter = 'enabled'">
          <span>启用</span>
          <span class="seg-count">{{ accounts.filter((a) => a.enabled).length }}</span>
        </button>
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'disabled' }" @click="statusFilter = 'disabled'">
          <span>停用</span>
          <span class="seg-count">{{ accounts.filter((a) => !a.enabled).length }}</span>
        </button>
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'cooldown' }" @click="statusFilter = 'cooldown'">
          <span>冷却中</span>
          <span class="seg-count">{{ accounts.filter(isAccInCooldown).length }}</span>
        </button>
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'error' }" @click="statusFilter = 'error'">
          <span>报错</span>
          <span class="seg-count">{{ accounts.filter((a) => Boolean(a.lastError)).length }}</span>
        </button>
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'bound' }" @click="statusFilter = 'bound'">
          <span>已绑代理</span>
          <span class="seg-count">{{ accounts.filter((a) => a.proxyMode === 'bound').length }}</span>
        </button>
        <button type="button" class="seg-btn" :class="{ active: statusFilter === 'direct' }" @click="statusFilter = 'direct'">
          <span>直连</span>
          <span class="seg-count">{{ accounts.filter((a) => a.proxyMode === 'direct').length }}</span>
        </button>
      </div>

      <div class="search-box">
        <Icon name="search" :size="14" class="search-icon" />
        <input v-model="searchQuery" class="input" placeholder="搜索账号名称或 ID..." />
      </div>
    </div>

    <!-- Multi-Select Batch Operations Toolbar -->
    <div
      v-if="selectedIds.size > 0"
      class="row"
      style="padding: 10px 16px; background: var(--accent-soft); border-bottom: 1px solid var(--accent-border); justify-content: space-between; flex-wrap: wrap; gap: 8px"
    >
      <div class="row" style="gap: 8px">
        <span class="pill blue">已勾选 {{ selectedIds.size }} 个账号</span>
        <button class="btn ghost sm" @click="selectedIds = new Set()">取消选择</button>
      </div>
      <div class="row" style="gap: 6px; flex-wrap: wrap">
        <select v-model="batchProxyVal" class="select" style="width: 170px; padding: 4px 8px; font-size: 12px">
          <option value="__direct__">批量设为：直连</option>
          <option v-for="px in proxies" :key="px.id" :value="px.id">
            绑代理：{{ px.label }}
          </option>
        </select>
        <button
          class="btn sm"
          @click="
            runBatchAction('bind-proxy', {
              proxyMode: batchProxyVal === '__direct__' ? 'direct' : 'bound',
              proxyId: batchProxyVal === '__direct__' ? null : batchProxyVal,
            })
          "
        >
          应用代理
        </button>
        <button v-if="defaultCheckinActivityId" class="btn success sm" @click="runBatchSelectedActivity(defaultCheckinActivityId, '签到')">
          批量签到
        </button>
        <button v-if="defaultQuotaActivityId" class="btn sm" @click="runBatchSelectedActivity(defaultQuotaActivityId, '查余额')">
          批量刷额度
        </button>
        <button class="btn sm" @click="runBatchAction('enable')">批量启用</button>
        <button class="btn sm" @click="runBatchAction('disable')">批量停用</button>
        <button class="btn sm" @click="runBatchAction('clear-cooldown')">批量解冻</button>
        <button class="btn sm danger" @click="runBatchAction('delete')">批量删除</button>
      </div>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width: 34px">
              <input type="checkbox" :checked="allFilteredSelected" @change="toggleSelectAll" />
            </th>
            <th>账号 / 指纹 / 优先级</th>
            <th>全链路绑定代理</th>
            <th>剩余额度 / 到期 (点击看包明细)</th>
            <th>并发 / 最近签到</th>
            <th>状态与冷却</th>
            <th style="width: 245px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="filteredAccounts.length === 0">
            <td colspan="7">
              <div class="empty-state">
                <div class="empty-icon"><Icon name="users" :size="20" /></div>
                <div class="empty-title">
                  {{ accounts.length === 0 ? `${channelMeta.name} 专区尚未添加账号` : '当前筛选条件下无匹配账号' }}
                </div>
                <div class="empty-desc">
                  {{
                    accounts.length === 0
                      ? '支持在远程无桌面 Linux 上先绑好 socks5h 代理再完成授权登录，或直接录入凭证。'
                      : '尝试清除搜索关键词或切换筛选标签。'
                  }}
                </div>
                <div v-if="accounts.length === 0" class="row" style="margin-top: 8px">
                  <button class="btn primary sm" @click="openRemoteLogin">
                    <Icon name="globe" :size="13" />
                    Linux 远程登录
                  </button>
                  <button class="btn sm" @click="openManualAdd">
                    <Icon name="plus" :size="13" />
                    手动录入凭证
                  </button>
                </div>
              </div>
            </td>
          </tr>
          <tr v-for="acc in filteredAccounts" :key="acc.id">
            <td>
              <input
                type="checkbox"
                :checked="selectedIds.has(acc.id)"
                @change="toggleSelectOne(acc.id)"
              />
            </td>
            <td>
              <div class="row" style="gap: 6px">
                <strong style="color: var(--ink)">{{ acc.name }}</strong>
                <span class="pill tabular" title="排序优先级（数值越小越优先）">P{{ acc.priority ?? 100 }}</span>
              </div>
              <div class="mono text-muted" style="font-size: 11px">{{ acc.id }}</div>
              <button
                v-if="acc.fingerprint?.deviceMid || acc.fingerprint?.deviceId"
                type="button"
                class="mono text-accent"
                style="font-size: 11px; margin-top: 2px; background: none; border: none; padding: 0; cursor: pointer; text-decoration: underline"
                title="点击查看完整固化设备指纹或重置轮换"
                @click="fpModalAcc = acc"
              >
                指纹 {{ (acc.fingerprint.deviceMid || acc.fingerprint.deviceId).slice(0, 14) }}...
              </button>
            </td>
            <td style="min-width: 225px">
              <select
                class="select"
                style="padding: 5px 8px; font-size: 12px"
                :value="acc.proxyMode === 'bound' && acc.proxyId ? acc.proxyId : '__direct__'"
                @change="onChangeProxyBinding(acc, ($event.target as HTMLSelectElement).value)"
              >
                <option value="__direct__">服务器直连 (Direct)</option>
                <option
                  v-if="acc.proxyMode === 'bound' && acc.proxyId && !proxies.some((p) => p.id === acc.proxyId)"
                  :value="acc.proxyId"
                >
                  已删除代理 ({{ acc.proxyId }}) — Fail-Closed 阻断中
                </option>
                <option v-for="px in proxies" :key="px.id" :value="px.id">
                  [{{ px.protocol }}] {{ px.label }} ({{ px.host }}:{{ px.port }})
                </option>
              </select>
              <div
                style="font-size: 11px; margin-top: 4px"
                :class="acc.proxyMode === 'bound' ? 'text-emerald' : 'text-amber'"
              >
                {{ acc.proxyMode === 'bound' ? '全链路强绑已生效，绝不回退直连' : '直连出口' }}
              </div>
            </td>
            <td class="tabular" style="min-width: 175px; cursor: pointer" title="点击查看积分包明细" @click="quotaDrawerAccId = acc.id">
              <div class="row" style="gap: 5px; flex-wrap: wrap; align-items: center">
                <span v-if="acc.quotaDetail?.unlimited" class="pill green" style="font-weight: 700">不限额度</span>
                <span v-else-if="acc.remainCredits === 0" class="pill red" style="font-weight: 700">额度耗尽 (0)</span>
                <template v-else-if="acc.remainCredits != null">
                  <strong class="text-emerald mono" style="font-size: 14px; text-decoration: underline dotted">
                    {{ formatNumber(acc.remainCredits) }}
                  </strong>
                  <span class="text-muted" style="font-size: 11px">{{ getQuotaUnit(acc) }}</span>
                </template>
                <button
                  v-else-if="defaultQuotaActivityId"
                  type="button"
                  class="pill amber"
                  style="cursor: pointer; border-style: dashed; font-weight: 600"
                  :disabled="isRowBusy(acc.id, defaultQuotaActivityId)"
                  title="尚未探测过该账号余额，点击立即实时查询"
                  @click.stop="quickRunAccountActivity(acc, defaultQuotaActivityId, '查额度')"
                >
                  {{ isRowBusy(acc.id, defaultQuotaActivityId) ? '查询中...' : '未查 · 点查额度' }}
                </button>
                <span v-else class="text-muted">—</span>

                <span v-if="acc.quotaDetail?.planName" class="pill purple" style="font-size: 10px">
                  {{ acc.quotaDetail.planName }}
                </span>
                <span v-if="acc.quotaDetail?.packages?.length" class="pill blue" style="font-size: 10px">
                  {{ acc.quotaDetail.packages.length }}包
                </span>
                <button
                  v-if="defaultQuotaActivityId && (acc.remainCredits != null || acc.quotaDetail?.unlimited)"
                  type="button"
                  class="btn ghost sm"
                  style="height: 20px; padding: 0 5px; font-size: 11px"
                  :disabled="isRowBusy(acc.id, defaultQuotaActivityId)"
                  title="实时刷新此账号积分/额度"
                  @click.stop="quickRunAccountActivity(acc, defaultQuotaActivityId, '查额度')"
                >
                  <Icon name="refresh" :size="11" />
                </button>
              </div>

              <div v-if="acc.quotaDetail?.total > 0 && !acc.quotaDetail?.unlimited" style="margin-top: 4px">
                <div class="mono text-muted" style="font-size: 10.5px; display: flex; justify-content: space-between; gap: 6px">
                  <span>已用 {{ formatNumber(acc.quotaDetail.used ?? 0) }} / 总 {{ formatNumber(acc.quotaDetail.total) }}</span>
                  <span v-if="getQuotaRemainPct(acc) !== null">{{ getQuotaRemainPct(acc) }}%</span>
                </div>
                <div class="progress-track" style="height: 4px; margin-top: 2px">
                  <div
                    class="progress-fill"
                    :style="{
                      width: `${getQuotaRemainPct(acc) ?? 0}%`,
                      background:
                        (getQuotaRemainPct(acc) ?? 0) <= 15
                          ? '#e11d48'
                          : (getQuotaRemainPct(acc) ?? 0) <= 40
                          ? '#d97706'
                          : '#059669',
                    }"
                  ></div>
                </div>
              </div>

              <div
                v-if="acc.nearestExpiryAt"
                style="font-size: 11px; margin-top: 3px"
                :class="formatExpiryCountdown(acc.nearestExpiryAt).urgent ? 'text-amber' : 'text-muted'"
              >
                到期：{{ formatExpiryCountdown(acc.nearestExpiryAt).text }}
              </div>
              <div
                v-else-if="acc.quotaDetail?.updatedAt"
                class="text-muted"
                style="font-size: 10.5px; margin-top: 2px"
              >
                查于 {{ new Date(acc.quotaDetail.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) }}
              </div>
            </td>
            <td>
              <div class="row tabular" style="gap: 6px; flex-wrap: nowrap">
                <span class="pill blue">{{ acc.inFlight || 0 }} /</span>
                <input
                  type="number"
                  min="1"
                  max="50"
                  class="input tabular"
                  style="width: 54px; padding: 3px 5px; text-align: center"
                  :value="acc.maxConcurrency"
                  @change="onChangeMaxConcurrency(acc, Number(($event.target as HTMLInputElement).value))"
                />
              </div>
              <div v-if="acc.checkinState?.lastRunAt" style="font-size: 11px; margin-top: 4px">
                <span :class="acc.checkinState.lastSuccess ? 'text-emerald' : 'text-rose'">
                  {{ acc.checkinState.lastSuccess ? '✓ 签到' : '✗ 签到' }}
                </span>
                <span class="text-muted mono" style="margin-left: 4px">
                  {{ new Date(acc.checkinState.lastRunAt).toLocaleTimeString('zh-CN', { hour12: false }) }}
                </span>
              </div>
            </td>
            <td>
              <div class="row" style="gap: 4px; flex-wrap: wrap">
                <span class="pill" :class="acc.enabled ? 'green' : 'red'">
                  {{ acc.enabled ? '运行中' : '已停用' }}
                </span>
                <span
                  v-if="acc.limitStatus?.limited"
                  class="pill amber"
                  :title="acc.limitStatus.reason"
                >
                  {{ acc.limitStatus.action === 'auto-disable' ? '限额停用' : '限额跳过' }}
                </span>
                <button
                  v-for="cd in acc.modelCooldowns || []"
                  :key="cd.model"
                  type="button"
                  class="pill amber mono"
                  style="cursor: pointer"
                  :title="`连续失败 ${cd.consecutiveFailures} 次${cd.reason ? ' · ' + cd.reason : ''}（点击立即解冻）`"
                  @click="clearAccountCooldown(acc, cd.model)"
                >
                  ❄ {{ cd.model }} ({{ fmtCooldownRemain(cd.cooldownUntil) }}) ×
                </button>
                <button
                  v-if="(acc.modelCooldowns?.length || 0) > 1 || (acc.cooldownUntil && acc.cooldownUntil > Date.now())"
                  type="button"
                  class="btn ghost sm"
                  style="height: 20px; padding: 0 6px; font-size: 11px"
                  @click="clearAccountCooldown(acc)"
                >
                  一键解冻
                </button>
              </div>
              <div
                v-if="acc.limitStatus?.todayRequests > 0"
                class="mono text-muted"
                style="font-size: 11px; margin-top: 3px"
              >
                今日 {{ acc.limitStatus.todayRequests }} 次 · {{ formatNumber(acc.limitStatus.todayTokens) }} tok
              </div>
              <div
                v-if="acc.lastError"
                class="text-rose"
                style="font-size: 11px; max-width: 190px; margin-top: 4px; cursor: pointer; text-decoration: underline dotted"
                :title="acc.lastError"
                @click="errorModalAcc = acc"
              >
                {{ acc.lastError.slice(0, 52) }}{{ acc.lastError.length > 52 ? '...' : '' }}
              </div>
            </td>
            <td>
              <div class="row" style="gap: 4px; flex-wrap: wrap">
                <button
                  v-if="defaultCheckinActivityId"
                  class="btn success sm"
                  :disabled="isRowBusy(acc.id, defaultCheckinActivityId)"
                  @click="quickRunAccountActivity(acc, defaultCheckinActivityId, '签到')"
                >
                  {{ isRowBusy(acc.id, defaultCheckinActivityId) ? '...' : '签到' }}
                </button>
                <button
                  v-if="defaultQuotaActivityId"
                  class="btn sm"
                  :disabled="isRowBusy(acc.id, defaultQuotaActivityId)"
                  @click="quickRunAccountActivity(acc, defaultQuotaActivityId, '查余额')"
                >
                  {{ isRowBusy(acc.id, defaultQuotaActivityId) ? '...' : '查余额' }}
                </button>
                <button class="btn sm" @click="openEditAccount(acc)">编辑</button>
                <button class="btn sm" @click="toggleEnabled(acc)">
                  {{ acc.enabled ? '停用' : '启用' }}
                </button>
                <button class="btn sm danger" @click="deleteAccount(acc)">删</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Quota Packages Detail Modal/Drawer -->
    <div v-if="quotaDrawerAcc" class="modal-mask" @click.self="quotaDrawerAccId = null">
      <div class="modal-box" style="max-width: 640px">
        <div class="modal-header">
          <div class="modal-title">{{ quotaDrawerAcc.name }} — 额度与积分包明细</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="quotaDrawerAccId = null">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="row" style="margin-bottom: 12px; justify-content: space-between; gap: 8px; flex-wrap: wrap">
          <div class="row" style="gap: 6px; flex-wrap: wrap">
            <span class="pill" :class="quotaDrawerAcc.quotaDetail?.unlimited ? 'green' : 'blue'">
              总剩余：{{ quotaDrawerAcc.quotaDetail?.unlimited ? '不限' : formatNumber(quotaDrawerAcc.remainCredits) }}
              {{ quotaDrawerAcc.quotaDetail?.unlimited ? '' : getQuotaUnit(quotaDrawerAcc) }}
            </span>
            <span v-if="quotaDrawerAcc.quotaDetail?.total > 0" class="pill tabular">
              已用 {{ formatNumber(quotaDrawerAcc.quotaDetail.used ?? 0) }} / 总量 {{ formatNumber(quotaDrawerAcc.quotaDetail.total) }}
            </span>
            <span v-if="quotaDrawerAcc.quotaDetail?.planName" class="pill purple">
              {{ quotaDrawerAcc.quotaDetail.planName }}
            </span>
          </div>
          <div class="row" style="gap: 8px">
            <button
              v-if="defaultQuotaActivityId"
              type="button"
              class="btn primary sm"
              :disabled="isRowBusy(quotaDrawerAcc.id, defaultQuotaActivityId)"
              @click="quickRunAccountActivity(quotaDrawerAcc, defaultQuotaActivityId, '查额度')"
            >
              <Icon name="refresh" :size="12" />
              {{ isRowBusy(quotaDrawerAcc.id, defaultQuotaActivityId) ? '查询中...' : '立即刷新最新额度' }}
            </button>
          </div>
        </div>
        <div class="text-muted" style="font-size: 11px; margin-bottom: 10px">
          最近同步：{{ fmtTime(quotaDrawerAcc.quotaDetail?.updatedAt || quotaDrawerAcc.updatedAt) }}
        </div>
        <div v-if="!quotaDrawerAcc.quotaDetail?.packages?.length" class="text-muted" style="padding: 18px 0; text-align: center">
          暂无子积分包明细（点击操作栏「查余额」可实时同步上游最新积分包）
        </div>
        <div v-else class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>积分包名称</th>
                <th>剩余 / 总量 (已用)</th>
                <th>类型</th>
                <th>到期时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(p, idx) in quotaDrawerAcc.quotaDetail.packages" :key="idx">
                <td style="font-weight: 600">{{ p.name }}</td>
                <td class="mono tabular">
                  <strong>{{ formatNumber(p.remain) }}</strong> / {{ formatNumber(p.total) }}
                  <span class="text-muted">({{ formatNumber(p.used) }})</span>
                </td>
                <td>
                  <span class="pill" :class="p.isPaid ? 'purple' : 'green'">
                    {{ p.isPaid ? '付费/会员' : '赠送/日常' }}
                  </span>
                </td>
                <td class="mono text-muted" style="font-size: 11px">{{ fmtTime(p.expiresAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Fingerprint Inspector & Rotate Modal -->
    <div v-if="fpModalAcc" class="modal-mask" @click.self="fpModalAcc = null">
      <div class="modal-box" style="max-width: 560px">
        <div class="modal-header">
          <div class="modal-title">{{ fpModalAcc.name }} — 固化硬件指纹详情</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="fpModalAcc = null">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div
          v-for="k in ['deviceId', 'machineId', 'deviceMid', 'installationId', 'deviceName', 'deviceModel', 'screenResolution', 'devicePublicKey']"
          :key="k"
          class="field"
        >
          <div class="row" style="justify-content: space-between">
            <label style="margin: 0">{{ k }}</label>
            <button
              v-if="fpModalAcc.fingerprint?.[k]"
              class="btn ghost sm"
              @click="copyText(String(fpModalAcc.fingerprint[k]), k)"
            >
              复制
            </button>
          </div>
          <input :value="fpModalAcc.fingerprint?.[k] || '—'" readonly class="input mono" />
        </div>
        <div class="row" style="justify-content: space-between; margin-top: 14px">
          <button class="btn amber" @click="rotateAccountFingerprint(fpModalAcc)">
            <Icon name="refresh" :size="13" />
            一键重置/轮换全新设备指纹
          </button>
          <button class="btn" @click="fpModalAcc = null">关闭</button>
        </div>
      </div>
    </div>

    <!-- Full Error Viewer Modal -->
    <div v-if="errorModalAcc" class="modal-mask" @click.self="errorModalAcc = null">
      <div class="modal-box" style="max-width: 540px">
        <div class="modal-header">
          <div class="modal-title">{{ errorModalAcc.name }} — 最近报错全文</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="errorModalAcc = null">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="code-block" style="color: var(--rose); white-space: pre-wrap">{{ errorModalAcc.lastError }}</div>
        <div class="row" style="justify-content: flex-end; margin-top: 12px">
          <button class="btn" @click="copyText(errorModalAcc.lastError, '错误信息')">复制报错</button>
          <button class="btn primary" @click="errorModalAcc = null">关闭</button>
        </div>
      </div>
    </div>

    <!-- Full Account Edit Modal -->
    <div v-if="showEditModal" class="modal-mask" @click.self="showEditModal = false">
      <div class="modal-box" style="max-width: 580px">
        <div class="modal-header">
          <div class="modal-title">编辑账号 — {{ editForm.name }}</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showEditModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>账号名称</label>
            <input v-model="editForm.name" class="input" />
          </div>
          <div class="field">
            <label>排序优先级 (priority，越小越优先)</label>
            <input v-model.number="editForm.priority" type="number" class="input tabular" />
          </div>
          <div class="field">
            <label>最大并发上限 (maxConcurrency)</label>
            <input v-model.number="editForm.maxConcurrency" type="number" min="1" class="input tabular" />
          </div>
          <div class="field">
            <label>手动修正剩余积分 (留空为未知/不限)</label>
            <input v-model="editForm.remainCredits" type="number" class="input tabular" placeholder="留空表示未知" />
          </div>
        </div>
        <div class="field">
          <label>手动修正最近到期时间 (北京时间，可选)</label>
          <input v-model="editForm.nearestExpiryInput" type="datetime-local" class="input mono" />
        </div>

        <div class="sub-card" style="margin-bottom: 12px">
          <div class="row" style="justify-content: space-between; margin-bottom: 8px">
            <strong style="font-size: 12px">已存凭证脱敏摘要与更新（留空不改，勾选「清空」可显式删除该字段）</strong>
            <button
              type="button"
              class="btn sm"
              :disabled="isRowBusy(editForm.id, 'refresh')"
              @click="manualRefreshToken(editForm.id)"
            >
              <Icon name="refresh" :size="12" />
              {{ isRowBusy(editForm.id, 'refresh') ? '刷新中...' : '在线刷新令牌' }}
            </button>
          </div>
          <div v-for="f in channelMeta.authFields" :key="f.key" class="field" style="margin-bottom: 8px">
            <div class="row" style="justify-content: space-between">
              <label style="margin: 0">
                {{ f.label }}
                <span v-if="editForm.credentialsSummary[f.key]" class="mono text-emerald" style="margin-left: 6px">
                  [当前: {{ editForm.credentialsSummary[f.key] }}]
                </span>
              </label>
              <label v-if="!f.required && editForm.credentialsSummary[f.key]" class="row" style="font-size: 11px; cursor: pointer">
                <input
                  type="checkbox"
                  :checked="editForm.clearCredentialKeys.includes(f.key)"
                  @change="toggleClearCredentialKey(f.key)"
                />
                <span class="text-rose">显式清空该字段</span>
              </label>
            </div>
            <select v-if="f.type === 'select'" v-model="editForm.credentialsPatch[f.key]" class="select">
              <option v-for="opt in f.options" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
            <textarea
              v-else-if="f.type === 'textarea'"
              v-model="editForm.credentialsPatch[f.key]"
              :disabled="editForm.clearCredentialKeys.includes(f.key)"
              rows="3"
              class="textarea mono"
              :placeholder="editForm.credentialsSummary[f.key] ? '留空保持原凭证不变，输入新值即覆盖' : f.placeholder || ''"
            ></textarea>
            <input
              v-else
              v-model="editForm.credentialsPatch[f.key]"
              :disabled="editForm.clearCredentialKeys.includes(f.key)"
              :type="f.type === 'password' ? 'password' : 'text'"
              class="input mono"
              :placeholder="editForm.credentialsSummary[f.key] ? '留空保持原凭证不变，输入新值则覆盖' : f.placeholder || ''"
            />
          </div>
        </div>

        <div v-if="editForm.lastError" class="row" style="justify-content: space-between; margin-bottom: 12px">
          <span class="text-rose" style="font-size: 12px">当前记录报错：{{ editForm.lastError.slice(0, 60) }}</span>
          <button type="button" class="btn sm" @click="editForm.lastError = null">清空错误状态</button>
        </div>

        <div class="row" style="justify-content: flex-end">
          <button class="btn" @click="showEditModal = false">取消</button>
          <button class="btn primary" @click="saveEditedAccount">保存修改</button>
        </div>
      </div>
    </div>

    <!-- Remote Headless Linux Login Modal -->
    <div v-if="showRemoteLogin" class="modal-mask" @click.self="closeRemoteLogin">
      <div class="modal-box" :style="showCloudBrowserPanel ? 'max-width: 980px; width: 96vw' : 'max-width: 660px'">
        <div class="modal-header">
          <div class="modal-title">{{ channelMeta.name }} — 防风控同代理隔离登录</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="closeRemoteLogin">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="step-bar">
          <div class="step-item" :class="{ active: !activeLoginSession }">1. 绑定独立代理出口</div>
          <div class="step-item" :class="{ active: Boolean(activeLoginSession) }">
            {{ showCloudBrowserPanel ? '2. 云端同代理隔离浏览器授权' : '2. 完成授权 / 凭证' }}
          </div>
          <div class="step-item">3. 同出口换证入库</div>
        </div>

        <template v-if="!showCloudBrowserPanel">
          <div class="field">
            <label>登录方式</label>
            <select v-model="loginForm.mode" class="select" :disabled="Boolean(activeLoginSession)">
              <option v-for="m in channelMeta.loginModes" :key="m.id" :value="m.id">
                {{ m.label }}
              </option>
            </select>
          </div>

          <div class="grid-2">
            <div class="field">
              <label>全程绑定代理节点（登录第 0 步起强制生效）</label>
              <select
                class="select"
                :disabled="Boolean(activeLoginSession)"
                :value="loginForm.proxyMode === 'bound' ? loginForm.proxyId : '__direct__'"
                @change="(e: any) => {
                  if (e.target.value === '__direct__') { loginForm.proxyMode = 'direct'; loginForm.proxyId = ''; }
                  else { loginForm.proxyMode = 'bound'; loginForm.proxyId = e.target.value; confirmDirectRisk = false; }
                }"
              >
                <option value="__direct__">服务器直连（高风控：机房 IP 易异常）</option>
                <option v-for="px in proxies" :key="px.id" :value="px.id">
                  [{{ px.protocol }}] {{ px.label }} ({{ px.host }}:{{ px.port }})
                </option>
              </select>
            </div>
            <div class="field">
              <label>账号备注名 (可选)</label>
              <input v-model="loginForm.accountName" class="input" :disabled="Boolean(activeLoginSession)" placeholder="留空自动生成" />
            </div>
          </div>

          <!-- Direct IP High-Risk Guard -->
          <div
            v-if="isDirectHighRisk && !activeLoginSession"
            style="
              margin-bottom: 12px;
              padding: 12px 14px;
              border-radius: 10px;
              border: 1px solid rgba(225, 29, 72, 0.35);
              background: rgba(225, 29, 72, 0.08);
            "
          >
            <div class="row" style="justify-content: space-between; align-items: flex-start; gap: 8px; flex-wrap: wrap">
              <div style="font-size: 12px; color: var(--rose); font-weight: 600; flex: 1; min-width: 240px">
                高风险警告：当前为「服务器机房 IP 直连」模式！
                <div style="font-weight: 400; margin-top: 4px; color: var(--ink)">
                  使用数据中心直连 IP 或与登录浏览器不一致的 IP 极易触发上游「登录环境异常」、短信验证拦截甚至封号。强烈建议先在全局代理池绑定干净的住宅/独享 socks5h 代理。
                </div>
              </div>
              <button
                type="button"
                class="btn sm"
                @click="
                  closeRemoteLogin();
                  emit('open-global-proxies');
                "
              >
                前往全局代理池添加
              </button>
            </div>
            <label class="row" style="margin-top: 8px; gap: 6px; font-size: 12px; cursor: pointer">
              <input v-model="confirmDirectRisk" type="checkbox" />
              <span>我已知晓机房直连 IP 封号风险，仍要继续直连登录</span>
            </label>
          </div>

          <!-- Cloud Same-Proxy Isolated Browser Toggle -->
          <div
            v-if="isBrowserLoginMode && !activeLoginSession"
            style="
              margin-bottom: 12px;
              padding: 10px 14px;
              border-radius: 10px;
              border: 1px solid var(--border);
              background: var(--surface-subtle);
            "
          >
            <label
              v-if="cloudBrowserAvailable"
              class="row"
              style="gap: 8px; font-size: 12px; cursor: pointer; align-items: flex-start"
            >
              <input v-model="useCloudBrowser" type="checkbox" style="margin-top: 2px" />
              <div>
                <strong style="color: var(--ink)">启用云端同代理隔离浏览器（强烈推荐，防「登录环境异常」）</strong>
                <div class="text-muted" style="font-size: 11px; margin-top: 2px">
                  在服务器内启动全新无痕独立 Chromium 实例，100% 强制走上方所选同一代理节点（远端 DNS、无 Referer 泄露、多号零 Cookie 串号），在下方画面直接点击/扫码/拖滑块即可自动换证入库。
                </div>
              </div>
            </label>
            <div v-else class="text-muted" style="font-size: 11px">
              提示：当前服务端未检测到 Chromium，将使用外部链接登录（请务必在本地使用<strong>无痕窗口 + 与所选节点一致的代理</strong>打开，避免双 IP 触发登录环境异常）。
            </div>
          </div>

          <div v-if="isAutoClawIntl && loginForm.mode === 'paste_callback' && !activeLoginSession" class="field">
            <label>国际版 OAuth 账号渠道（点击开始后将先弹出阿里云滑块，通过后打开隔离浏览器）</label>
            <div class="row" style="gap: 8px">
              <button
                type="button"
                class="btn sm"
                :class="{ primary: loginForm.oauthVendor === 'zai' }"
                @click="loginForm.oauthVendor = 'zai'"
              >
                Z.AI 账号登录（推荐）
              </button>
              <button
                type="button"
                class="btn sm"
                :class="{ primary: loginForm.oauthVendor === 'google' }"
                @click="loginForm.oauthVendor = 'google'"
              >
                Google 账号登录
              </button>
            </div>
          </div>

          <div v-if="isBohriumChannel && loginForm.mode === 'browser' && !activeLoginSession" class="field">
            <label>玻尔·科学空间登录区域</label>
            <div class="row" style="gap: 8px">
              <button
                type="button"
                class="btn sm"
                :class="{ primary: loginForm.region !== 'intl' }"
                @click="loginForm.region = 'cn'"
              >
                国内版（手机 / 微信 / 邮箱 / CARSI 高校）
              </button>
              <button
                type="button"
                class="btn sm"
                :class="{ primary: loginForm.region === 'intl' }"
                @click="loginForm.region = 'intl'"
              >
                国际版（Google / 邮箱）
              </button>
            </div>
          </div>

          <div v-if="isAwsQuickChannel && loginForm.mode === 'paste_callback' && !activeLoginSession" class="grid-2">
            <div class="field">
              <label>Amazon Quick 账号类型</label>
              <select v-model="loginForm.quickProvider" class="select">
                <option value="social">个人 / Social 登录（默认）</option>
                <option value="enterprise">企业 IAM Identity Center (Enterprise)</option>
              </select>
            </div>
            <div class="field">
              <label>AWS 区域 (Region，可选)</label>
              <input v-model="loginForm.region" class="input mono" placeholder="默认 us-east-1" />
            </div>
          </div>

          <div v-if="loginForm.mode === 'engine'" class="grid-2">
            <div class="field">
              <label>本地 opencode2api 引擎地址</label>
              <input
                v-model="loginForm.engineBaseUrl"
                class="input mono"
                placeholder="http://127.0.0.1:18080/v1"
              />
            </div>
            <div class="field">
              <label>引擎 Server Key（config.json 中的 server_keys）</label>
              <input
                v-model="loginForm.apiKey"
                type="password"
                class="input mono"
                placeholder="填写至少 8 位 server_key"
              />
            </div>
          </div>

          <div v-if="loginForm.mode === 'sms'">
            <div class="grid-2">
              <div class="field">
                <label>中国大陆手机号（走所选代理发码）</label>
                <div class="row" style="gap: 6px">
                  <input v-model="loginForm.phone" class="input mono" style="flex: 1" placeholder="138..." />
                  <button
                    type="button"
                    class="btn sm"
                    :disabled="!canStartRemoteLogin || smsSending || smsCooldownSec > 0"
                    @click="sendAutoClawSmsCode"
                  >
                    {{ smsSending ? '发送中...' : smsCooldownSec > 0 ? `${smsCooldownSec}s 后重发` : '获取验证码' }}
                  </button>
                </div>
              </div>
              <div class="field">
                <label>6 位短信验证码</label>
                <input
                  v-model="loginForm.smsCode"
                  class="input mono"
                  maxlength="6"
                  placeholder="收到短信后输入 6 位数字"
                  @keydown.enter.prevent="startRemoteLogin"
                />
              </div>
            </div>
            <div v-if="smsLoginId" class="text-emerald" style="font-size: 12px; margin-bottom: 8px">
              验证码会话已就绪，请输入短信中的 6 位数字验证码后点击下方「验证并登录」。
            </div>
          </div>

          <div v-if="loginForm.mode === 'phone'" class="grid-2">
            <div class="field">
              <label>手机号 (后端 AES-128-CFB 加密)</label>
              <input v-model="loginForm.phone" class="input" placeholder="138..." />
            </div>
            <div class="field">
              <label>登录密码</label>
              <input v-model="loginForm.password" type="password" class="input" placeholder="输入账号密码" />
            </div>
          </div>

          <div v-if="loginForm.mode === 'token'">
            <div v-if="isModelScopeChannel" class="field">
              <label>ModelScope ms- 令牌（支持多行批量导入，逐条走所选代理探活并按 HavanaId 自动去重）</label>
              <textarea
                v-model="loginForm.accessToken"
                rows="5"
                class="textarea mono"
                placeholder="每行一条 ms- 令牌：&#10;ms-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx&#10;ms-yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy"
              ></textarea>
            </div>
            <div v-else-if="isZCodeChannel" class="grid-2">
              <div class="field">
                <label>API Key (coding-plan，可选)</label>
                <input v-model="loginForm.apiKey" type="password" class="input mono" placeholder="编码套餐 apiKey.secret" />
              </div>
              <div class="field">
                <label>JWT Token (start-plan / 领套餐，可选)</label>
                <input v-model="loginForm.jwt" type="password" class="input mono" placeholder="eyJ..." />
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'gemini'">
              <div class="field">
                <label>Gemini 网页 Cookie（需含 __Secure-1PSID / __Secure-1PSIDTS）</label>
                <textarea
                  v-model="loginForm.cookieHeader"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴 gemini.google.com 的 Cookie 字符串，或浏览器导出的 Cookie JSON 数组"
                ></textarea>
              </div>
              <div class="field">
                <label>界面语言（可选）</label>
                <input v-model="loginForm.language" class="input mono" placeholder="默认 en-US，例如 zh-CN" />
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'codex' || channelMeta.id === 'antigravity'">
              <div class="field">
                <label>{{ channelMeta.id === 'codex' ? 'Codex auth.json / 凭据 JSON（推荐）' : 'Google OAuth 凭据 JSON（推荐）' }}</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  :placeholder="channelMeta.id === 'codex' ? '粘贴 ~/.codex/auth.json 全文，或只填下方 refresh_token' : '粘贴 antigravity-oauth-token 或 oauth_creds.json 全文'"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>Refresh Token（未贴 JSON 时必填）</label>
                  <input v-model="loginForm.refreshToken" type="password" class="input mono" :placeholder="channelMeta.id === 'codex' ? 'rt_...' : 'Google OAuth refresh_token'" />
                </div>
                <div class="field">
                  <label>Access Token（可选）</label>
                  <input v-model="loginForm.accessToken" type="password" class="input mono" placeholder="临时 access_token" />
                </div>
                <div class="field">
                  <label>Cloud Code Project / Account ID（可选）</label>
                  <input v-model="loginForm.projectId" class="input mono" placeholder="留空自动识别" />
                </div>
                <div v-if="channelMeta.id !== 'codex'" class="field">
                  <label>OAuth Client ID（可选）</label>
                  <input v-model="loginForm.clientId" class="input mono" placeholder="默认官方客户端" />
                </div>
                <div v-if="channelMeta.id !== 'codex'" class="field">
                  <label>OAuth Client Secret（可选）</label>
                  <input v-model="loginForm.clientSecret" type="password" class="input mono" placeholder="默认官方客户端" />
                </div>
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'custom-api'">
              <div class="grid-2">
                <div class="field">
                  <label>上游 Base URL（必填）</label>
                  <input v-model="loginForm.baseUrl" class="input mono" placeholder="https://api.example.com/v1" />
                </div>
                <div class="field">
                  <label>API Key（必填）</label>
                  <input v-model="loginForm.apiKey" type="password" class="input mono" placeholder="sk-..." />
                </div>
                <div class="field">
                  <label>上游协议</label>
                  <select v-model="loginForm.upstreamProtocol" class="select">
                    <option value="auto">自动识别 (auto)</option>
                    <option value="openai-chat">OpenAI Chat Completions</option>
                    <option value="openai-responses">OpenAI Responses</option>
                    <option value="anthropic">Anthropic Messages</option>
                  </select>
                </div>
                <div class="field">
                  <label>支持模型列表（逗号分隔，可选）</label>
                  <input v-model="loginForm.supportedModels" class="input mono" placeholder="留空自动拉取 /models" />
                </div>
              </div>
              <div class="field">
                <label>自定义请求头 JSON（可选）</label>
                <input v-model="loginForm.customHeaders" class="input mono" placeholder='例如 {"X-Custom-Header":"value"}' />
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'officeace'">
              <div class="field">
                <label>果办 OfficeAce 凭据 JSON（推荐，与下方 AppKey/AppSecret 二选一）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴完整凭据 JSON"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>MaaS AppKey（未贴 JSON 时必填）</label>
                  <input v-model="loginForm.modelAppKey" class="input mono" placeholder="modelAppKey" />
                </div>
                <div class="field">
                  <label>MaaS AppSecret（未贴 JSON 时必填）</label>
                  <input v-model="loginForm.modelAppSecret" type="password" class="input mono" placeholder="modelAppSecret" />
                </div>
              </div>
              <div class="field">
                <label>MaaS Base URL（可选）</label>
                <input v-model="loginForm.maasBaseUrl" class="input mono" placeholder="留空使用官方默认地址" />
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'codearts'">
              <div class="field">
                <label>华为码道 Session JSON（推荐，含 DPoP 自动续期密钥）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴桌面端 Session JSON，或填写下方 AK/SK"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>Access Key (AK)</label>
                  <input v-model="loginForm.accessKey" class="input mono" placeholder="永久 AK 或临时 STS AK" />
                </div>
                <div class="field">
                  <label>Secret Key (SK)</label>
                  <input v-model="loginForm.secretKey" type="password" class="input mono" placeholder="对应 SK" />
                </div>
                <div class="field">
                  <label>Security Token（临时 STS 可选）</label>
                  <input v-model="loginForm.securityToken" type="password" class="input mono" placeholder="可选" />
                </div>
                <div class="field">
                  <label>Refresh Token（可选）</label>
                  <input v-model="loginForm.refreshToken" type="password" class="input mono" placeholder="可选" />
                </div>
              </div>
            </div>
            <div v-else-if="isDoubaoChannel">
              <div class="field">
                <label>豆包 Cookie / 账号备份 JSON（需含 sessionid=...）</label>
                <textarea
                  v-model="loginForm.cookieHeader"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴完整 Cookie 字符串（含 sessionid=...）或账号备份 JSON"
                ></textarea>
              </div>
              <div class="field">
                <label>Device ID（可选）</label>
                <input v-model="loginForm.deviceId" class="input mono" placeholder="留空自动生成/识别" />
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'kimi-work'">
              <div class="field">
                <label>Kimi 桌面端 config.json 全文（推荐）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴 Kimi 桌面端 config.json 内容，或填写下方 Work Token"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>Work Token（未贴 JSON 时必填）</label>
                  <input v-model="loginForm.workToken" type="password" class="input mono" placeholder="Work Token" />
                </div>
                <div class="field">
                  <label>Web Refresh Token（可选）</label>
                  <input v-model="loginForm.webRefreshToken" type="password" class="input mono" placeholder="可选自动续期" />
                </div>
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'kiro'">
              <div class="field">
                <label>Kiro 凭据 JSON（推荐，例如 kiro-auth-token.json）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴 Kiro 凭据 JSON，或填写下方 Refresh Token"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>Refresh Token（未贴 JSON 时必填）</label>
                  <input v-model="loginForm.refreshToken" type="password" class="input mono" placeholder="aor..." />
                </div>
                <div class="field">
                  <label>Profile ARN（可选）</label>
                  <input v-model="loginForm.profileArn" class="input mono" placeholder="arn:aws:codewhisperer:..." />
                </div>
                <div class="field">
                  <label>AWS Region（可选）</label>
                  <input v-model="loginForm.region" class="input mono" placeholder="默认 us-east-1" />
                </div>
                <div class="field">
                  <label>OAuth Client ID（IDC 可选）</label>
                  <input v-model="loginForm.clientId" class="input mono" placeholder="可选" />
                </div>
              </div>
            </div>
            <div v-else-if="isAwsQuickChannel">
              <div class="field">
                <label>Amazon Quick 凭据 JSON（推荐）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴凭据 JSON，或填写下方 Refresh Token / ID Token"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>Refresh Token</label>
                  <input v-model="loginForm.refreshToken" type="password" class="input mono" placeholder="Refresh Token" />
                </div>
                <div class="field">
                  <label>ID Token（可选）</label>
                  <input v-model="loginForm.idToken" type="password" class="input mono" placeholder="可选" />
                </div>
                <div class="field">
                  <label>Tenant URL（可选）</label>
                  <input v-model="loginForm.tenantUrl" class="input mono" placeholder="https://..." />
                </div>
                <div class="field">
                  <label>AWS Region（可选）</label>
                  <input v-model="loginForm.region" class="input mono" placeholder="默认 us-east-1" />
                </div>
              </div>
            </div>
            <div v-else-if="isBohriumChannel">
              <div class="field">
                <label>玻尔凭据（brmToken / Cookie / 导出 JSON / 桌面 .cookies / cpa_ Key）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="直接粘贴 brmToken、Cookie、JSON 或 cpa_ 模型网关 API Key"
                ></textarea>
              </div>
              <div class="field">
                <label>邀请码（可选）</label>
                <input v-model="loginForm.inviteRef" class="input mono" placeholder="可选邀请码或链接" />
              </div>
            </div>
            <div v-else-if="isLoomyChannel">
              <div class="field">
                <label>Loomy Auth Session JSON / Session Token / Web Cookie</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴 auth-session.json、loomy_web_session Cookie 或 Session Token"
                ></textarea>
              </div>
            </div>
            <div v-else-if="isPhanthyWorkChannel">
              <div class="field">
                <label>PhanthyWork credentials.json（推荐）</label>
                <textarea
                  v-model="loginForm.sessionJson"
                  rows="4"
                  class="textarea mono"
                  placeholder="粘贴 credentials.json，或填写下方 Access Token / Refresh Token"
                ></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>Access Token</label>
                  <input v-model="loginForm.accessToken" type="password" class="input mono" placeholder="Access Token" />
                </div>
                <div class="field">
                  <label>Refresh Token（可选）</label>
                  <input v-model="loginForm.refreshToken" type="password" class="input mono" placeholder="Refresh Token" />
                </div>
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'opencode'" class="grid-2">
              <div class="field">
                <label>OpenCode API Key（必填）</label>
                <input v-model="loginForm.apiKey" type="password" class="input mono" placeholder="粘贴 OpenCode Console API Key" />
              </div>
              <div class="field">
                <label>Base URL（可选）</label>
                <input v-model="loginForm.baseUrl" class="input mono" placeholder="留空使用官方默认" />
              </div>
              <div class="field">
                <label>Organization ID（可选）</label>
                <input v-model="loginForm.orgId" class="input mono" placeholder="可选 orgId" />
              </div>
              <div class="field">
                <label>上游协议</label>
                <select v-model="loginForm.upstreamProtocol" class="select">
                  <option value="auto">自动 (auto)</option>
                  <option value="openai-chat">OpenAI Chat</option>
                  <option value="openai-responses">OpenAI Responses</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </div>
            </div>
            <div v-else-if="channelMeta.id === 'stepcode'">
              <div class="field">
                <label>StepFun API Key 或 ~/.stepcode/auth.json 全文</label>
                <textarea
                  v-model="loginForm.apiKey"
                  rows="3"
                  class="textarea mono"
                  placeholder="粘贴 StepFun API Key 或 auth.json 内容"
                ></textarea>
              </div>
              <div class="field">
                <label>计费档位 (profile)</label>
                <select v-model="loginForm.profile" class="select">
                  <option value="step_plan">Step Plan 套餐（推荐）</option>
                  <option value="default">通用默认 (default)</option>
                </select>
              </div>
            </div>
            <div v-else class="grid-2">
              <div class="field">
                <label>Access Token</label>
                <input v-model="loginForm.accessToken" type="password" class="input mono" placeholder="粘贴访问令牌直接入库" />
              </div>
              <div class="field">
                <label>Refresh Token（可选，用于自动续期）</label>
                <input v-model="loginForm.refreshToken" type="password" class="input mono" placeholder="可选 refreshToken" />
              </div>
              <div v-if="isAutoClawChannel" class="field" style="grid-column: 1 / -1">
                <label>Device ID（可选，64 位十六进制；留空自动从 JWT 或随机生成）</label>
                <input v-model="loginForm.deviceId" class="input mono" placeholder="留空自动生成" />
              </div>
            </div>
          </div>

          <div
            v-if="batchTokenReport.length > 0"
            style="margin-top: 12px; padding: 12px; background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 8px; max-height: 200px; overflow-y: auto"
          >
            <div style="font-size: 12px; font-weight: 700; margin-bottom: 6px">批量探活逐条回执 ({{ batchTokenReport.length }} 条)</div>
            <div v-for="(item, idx) in batchTokenReport" :key="idx" class="row" style="font-size: 12px; margin-bottom: 4px">
              <span class="pill" :class="item.ok ? 'green' : 'red'">{{ item.ok ? '成功' : '失败' }}</span>
              <span class="mono">{{ item.tokenMasked }}</span>
              <span style="color: var(--muted)">{{ item.ok ? item.accountName : item.error }}</span>
            </div>
          </div>
        </template>

        <div v-if="!activeLoginSession" class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="closeRemoteLogin">取消</button>
          <button
            class="btn primary"
            :disabled="!canStartRemoteLogin || (loginForm.mode === 'sms' && !smsLoginId)"
            @click="startRemoteLogin"
          >
            {{
              loginBusy
                ? '正在处理...'
                : loginForm.mode === 'sms'
                ? '验证短信并登录'
                : isAutoClawIntl && loginForm.mode === 'paste_callback'
                ? '滑块验证并开启 OAuth 登录'
                : '开始防风控远程登录'
            }}
          </button>
        </div>

        <!-- Active Cloud Isolated Browser Live Viewport -->
        <div v-else-if="showCloudBrowserPanel" style="margin-top: 8px">
          <div
            class="row"
            style="
              justify-content: space-between;
              gap: 8px;
              flex-wrap: wrap;
              padding: 8px 12px;
              background: var(--surface-subtle);
              border: 1px solid var(--border);
              border-radius: 10px 10px 0 0;
            "
          >
            <div class="row" style="gap: 6px; flex-wrap: wrap">
              <span class="pill" :class="activeLoginSession.proxyMode === 'bound' ? 'green' : 'amber'">
                出口：{{ activeLoginSession.exitLabel || '直连' }}
              </span>
              <span class="pill blue">独立隔离 Profile</span>
              <span class="pill" :class="browserConnected ? 'green' : 'amber'">
                {{ browserConnected ? '画面实时同步' : '连接画面中...' }}
              </span>
            </div>
            <div class="row" style="gap: 6px">
              <button type="button" class="btn sm" @click="sendBrowserInput({ type: 'back' })">后退</button>
              <button type="button" class="btn sm" @click="sendBrowserInput({ type: 'reload' })">刷新</button>
              <button type="button" class="btn sm" @click="showExternalLinkFallback = !showExternalLinkFallback">
                {{ showExternalLinkFallback ? '隐藏外部链接' : '外部链接兜底' }}
              </button>
              <button type="button" class="btn sm danger" @click="closeRemoteLogin">取消登录</button>
            </div>
          </div>

          <div
            style="
              padding: 6px 12px;
              background: var(--surface);
              border-left: 1px solid var(--border);
              border-right: 1px solid var(--border);
              font-size: 11px;
              display: flex;
              align-items: center;
              gap: 8px;
            "
          >
            <span class="text-muted">当前页面：</span>
            <span class="mono" style="flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink)">
              {{ browserCurrentUrl || activeLoginSession.authUrl }}
            </span>
          </div>

          <div
            tabindex="0"
            style="
              position: relative;
              width: 100%;
              aspect-ratio: 1080 / 760;
              max-height: 58vh;
              background: #0f172a;
              border: 1px solid var(--border);
              overflow: hidden;
              outline: none;
              display: flex;
              align-items: center;
              justify-content: center;
              user-select: none;
              cursor: pointer;
            "
            @keydown="onViewportKeyDown"
          >
            <img
              v-if="browserFrameDataUrl"
              ref="browserViewportRef"
              :src="browserFrameDataUrl"
              alt="云端同代理隔离浏览器画面"
              draggable="false"
              style="width: 100%; height: 100%; object-fit: contain; display: block"
              @mousedown.prevent="onViewportMouseDown"
              @mousemove="onViewportMouseMove"
              @mouseup="onViewportMouseUp"
              @mouseleave="onViewportMouseUp"
              @wheel.prevent="onViewportWheel"
            />
            <div v-else style="color: #cbd5e1; font-size: 13px; text-align: center; padding: 24px">
              正在通过 {{ activeLoginSession.exitLabel || '所选出口' }} 启动隔离 Chromium 并加载登录页，请稍候…
            </div>
          </div>

          <!-- Quick Text / IME / Verification Code Bar -->
          <div
            class="row"
            style="
              gap: 6px;
              padding: 8px 10px;
              background: var(--surface-subtle);
              border: 1px solid var(--border);
              border-top: none;
              border-radius: 0 0 10px 10px;
            "
          >
            <input
              v-model="browserTextInput"
              class="input"
              style="flex: 1; font-size: 12px"
              placeholder="点击上方输入框后，可在此直接粘贴/输入手机号、邮箱、密码、验证码或中文并按回车发送"
              @keydown.enter.prevent="sendQuickBrowserText"
            />
            <button type="button" class="btn primary sm" @click="sendQuickBrowserText">发送文本</button>
            <button type="button" class="btn sm" @click="sendBrowserInput({ type: 'key', key: 'Backspace' })">退格</button>
            <button type="button" class="btn sm" @click="sendBrowserInput({ type: 'key', key: 'Enter' })">回车</button>
          </div>

          <div style="font-size: 12px; color: var(--accent); margin-top: 8px">
            {{ activeLoginSession.hint }}
          </div>
          <div v-if="browserError" style="font-size: 12px; color: var(--rose); margin-top: 4px">
            {{ browserError }}
          </div>

          <!-- Collapsible External Link Fallback -->
          <div
            v-if="showExternalLinkFallback"
            style="margin-top: 10px; padding: 10px 12px; border: 1px dashed var(--border); border-radius: 8px"
          >
            <div v-if="activeLoginSession.authUrl" class="field" style="margin-bottom: 8px">
              <label>外部链接兜底（若在本地浏览器打开，请务必开无痕模式并挂相同代理，否则不同 IP 易触发风控）</label>
              <div class="row">
                <a
                  :href="activeLoginSession.authUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="btn sm"
                >
                  <Icon name="external" :size="13" />
                  外部打开
                </a>
                <button class="btn sm" @click="copyText(activeLoginSession.authUrl, '授权链接')">
                  <Icon name="copy" :size="13" />
                  复制链接
                </button>
                <input :value="activeLoginSession.authUrl" readonly class="input mono" style="flex: 1" />
              </div>
            </div>
            <div v-if="activeLoginSession.mode === 'paste_callback'" class="row" style="gap: 6px">
              <input
                v-model="pastedCallbackUrl"
                class="input mono"
                style="flex: 1"
                placeholder="手动粘贴回调 URL (可选：云端浏览器通常会自动拦截)"
              />
              <button class="btn primary sm" :disabled="loginBusy" @click="submitPastedCallback">手动提交回调</button>
            </div>
          </div>
        </div>

        <!-- External / Fallback Login View -->
        <div
          v-else
          style="
            margin-top: 14px;
            padding: 14px 16px;
            background: var(--accent-soft);
            border-radius: 10px;
            border: 1px solid var(--accent-border);
          "
        >
          <div class="row" style="justify-content: space-between; margin-bottom: 8px; gap: 8px; flex-wrap: wrap">
            <div style="font-size: 13px; color: var(--accent); font-weight: 500; flex: 1">
              {{ activeLoginSession.hint }}
            </div>
            <button
              v-if="cloudBrowserAvailable && activeLoginSession.mode !== 'qr' && activeLoginSession.authUrl && activeLoginSession.status === 'pending'"
              type="button"
              class="btn primary sm"
              :disabled="loginBusy"
              @click="openCloudBrowserForSession"
            >
              改用云端同代理浏览器打开
            </button>
          </div>
          <div v-if="activeLoginSession.qrDataUrl" style="margin: 12px 0; text-align: center">
            <img
              :src="activeLoginSession.qrDataUrl"
              alt="登录二维码"
              style="
                width: 210px;
                height: 210px;
                background: #ffffff;
                padding: 10px;
                border-radius: 12px;
                border: 1px solid var(--border);
                display: inline-block;
              "
            />
          </div>
          <div v-if="activeLoginSession.authUrl" class="field">
            <label>官方授权链接（请务必在无痕窗口 + 相同代理节点下打开，避免双 IP / Cookie 串号风控）</label>
            <div class="row">
              <a
                :href="activeLoginSession.authUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="btn primary sm"
              >
                <Icon name="external" :size="13" />
                打开登录页
              </a>
              <button class="btn sm" @click="copyText(activeLoginSession.authUrl, '授权链接')">
                <Icon name="copy" :size="13" />
                复制链接
              </button>
              <input :value="activeLoginSession.authUrl" readonly class="input mono" style="flex: 1" />
            </div>
          </div>

          <div v-if="activeLoginSession.mode === 'paste_callback'" class="field" style="margin-top: 12px; margin-bottom: 0">
            <label>粘贴本地浏览器跳转后的完整回调网址 (http://127.0.0.1:... 或 office-raccoon://...)</label>
            <input
              v-model="pastedCallbackUrl"
              class="input mono"
              placeholder="把浏览器地址栏里的整串回调 URL 粘到这里"
            />
            <div class="row" style="justify-content: flex-end; margin-top: 12px">
              <button class="btn" @click="closeRemoteLogin">关闭</button>
              <button class="btn primary" :disabled="loginBusy" @click="submitPastedCallback">
                {{ loginBusy ? '走代理换证中...' : '提交回调并完成登录' }}
              </button>
            </div>
          </div>

          <div v-else class="row" style="justify-content: space-between; margin-top: 10px">
            <span class="pill amber">状态：{{ activeLoginSession.status }}（后端正走 {{ activeLoginSession.exitLabel || '代理' }} 轮询…）</span>
            <button class="btn sm" @click="closeRemoteLogin">取消本次登录</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Manual Credential Modal -->
    <div v-if="showManualAdd" class="modal-mask" @click.self="showManualAdd = false">
      <div class="modal-box">
        <div class="modal-header">
          <div class="modal-title">手动录入 {{ channelMeta.name }} 账号凭证</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showManualAdd = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>账号名称</label>
            <input v-model="manualForm.name" class="input" placeholder="如 wb-cn-主号" />
          </div>
          <div class="field">
            <label>最大并发流数 (maxConcurrency)</label>
            <input v-model.number="manualForm.maxConcurrency" type="number" min="1" class="input tabular" />
          </div>
        </div>
        <div class="field">
          <label>绑定代理节点（对话 / 签到 / 活动全链路强制生效）</label>
          <select
            class="select"
            :value="manualForm.proxyMode === 'bound' ? manualForm.proxyId : '__direct__'"
            @change="(e: any) => {
              if (e.target.value === '__direct__') { manualForm.proxyMode = 'direct'; manualForm.proxyId = ''; }
              else { manualForm.proxyMode = 'bound'; manualForm.proxyId = e.target.value; }
            }"
          >
            <option value="__direct__">服务器直连</option>
            <option v-for="px in proxies" :key="px.id" :value="px.id">
              [{{ px.protocol }}] {{ px.label }} ({{ px.host }}:{{ px.port }})
            </option>
          </select>
        </div>
        <div v-for="f in channelMeta.authFields" :key="f.key" class="field">
          <label>{{ f.label }}</label>
          <select v-if="f.type === 'select'" v-model="manualForm.credentials[f.key]" class="select">
            <option v-for="opt in f.options" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
          <textarea
            v-else-if="f.type === 'textarea'"
            v-model="manualForm.credentials[f.key]"
            rows="3"
            class="textarea mono"
            :placeholder="f.placeholder || ''"
          ></textarea>
          <input
            v-else
            v-model="manualForm.credentials[f.key]"
            :type="f.type === 'password' ? 'password' : 'text'"
            class="input mono"
            :placeholder="f.placeholder || ''"
          />
        </div>
        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="showManualAdd = false">取消</button>
          <button class="btn primary" @click="createManualAccount">保存账号</button>
        </div>
      </div>
    </div>
  </section>
</template>
