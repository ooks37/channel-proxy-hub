<script setup lang="ts">
import { ref, computed, onUnmounted } from 'vue';
import { apiFetch } from '../api/client';
import { copyToClipboard, formatExpiryCountdown, formatNumber } from '../utils/clipboard';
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
const quotaDrawerAcc = ref<any>(null);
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
  accessToken: '',
  refreshToken: '',
  jwt: '',
  apiKey: '',
  uid: '',
});
const activeLoginSession = ref<any>(null);
const batchTokenReport = ref<any[]>([]);
const pastedCallbackUrl = ref('');
const loginBusy = ref(false);
let pollTimer: ReturnType<typeof setInterval> | null = null;

const isModelScopeChannel = computed(
  () => props.channelMeta.id === 'modelscope-cn' || props.channelMeta.id === 'modelscope-intl'
);
const isZCodeChannel = computed(
  () => props.channelMeta.id === 'zcode-cn' || props.channelMeta.id === 'zcode-intl'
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

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

onUnmounted(stopPolling);

function openRemoteLogin() {
  stopPolling();
  activeLoginSession.value = null;
  batchTokenReport.value = [];
  pastedCallbackUrl.value = '';
  const defaultProxy = props.proxies[0]?.id || '';
  loginForm.value = {
    mode: props.channelMeta.loginModes?.[0]?.id || 'token',
    proxyMode: defaultProxy ? 'bound' : 'direct',
    proxyId: defaultProxy,
    accountName: '',
    phone: '',
    password: '',
    accessToken: '',
    refreshToken: '',
    jwt: '',
    apiKey: '',
    uid: '',
  };
  showRemoteLogin.value = true;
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

async function startRemoteLogin() {
  loginBusy.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/login/start`, {
      method: 'POST',
      body: JSON.stringify(loginForm.value),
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
    if (res.mode === 'poll') {
      pollTimer = setInterval(async () => {
        try {
          const st = await apiFetch(`/api/channels/${props.channelMeta.id}/login/status/${res.loginId}`);
          activeLoginSession.value = st.session;
          if (st.session.status === 'completed') {
            stopPolling();
            emit('notify', '远程云端轮询登录成功，账号已入库');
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
    await apiFetch(`/api/channels/${props.channelMeta.id}/login/submit-callback`, {
      method: 'POST',
      body: JSON.stringify({
        loginId: activeLoginSession.value.loginId,
        callbackUrl: pastedCallbackUrl.value.trim(),
      }),
    });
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
      <div class="row">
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
            <td class="tabular" style="cursor: pointer" title="点击查看积分包明细" @click="quotaDrawerAcc = acc">
              <div class="row" style="gap: 6px">
                <span v-if="acc.quotaDetail?.unlimited" class="pill green">不限额度</span>
                <span v-else-if="acc.remainCredits === 0" class="pill red">额度耗尽 (0)</span>
                <strong v-else style="color: var(--ink); text-decoration: underline dotted">
                  {{ formatNumber(acc.remainCredits) }}
                </strong>
                <span v-if="acc.quotaDetail?.packages?.length" class="pill blue" style="font-size: 10px">
                  {{ acc.quotaDetail.packages.length }}包
                </span>
              </div>
              <div
                style="font-size: 11px; margin-top: 2px"
                :class="formatExpiryCountdown(acc.nearestExpiryAt).urgent ? 'text-amber' : 'text-muted'"
              >
                {{ formatExpiryCountdown(acc.nearestExpiryAt).text }}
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
    <div v-if="quotaDrawerAcc" class="modal-mask" @click.self="quotaDrawerAcc = null">
      <div class="modal-box" style="max-width: 600px">
        <div class="modal-header">
          <div class="modal-title">{{ quotaDrawerAcc.name }} — 额度与积分包明细</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="quotaDrawerAcc = null">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="row" style="margin-bottom: 12px; justify-content: space-between">
          <div>
            <span class="pill" :class="quotaDrawerAcc.quotaDetail?.unlimited ? 'green' : 'blue'">
              总剩余：{{ quotaDrawerAcc.quotaDetail?.unlimited ? '不限' : formatNumber(quotaDrawerAcc.remainCredits) }}
            </span>
            <span v-if="quotaDrawerAcc.quotaDetail?.planName" class="pill purple" style="margin-left: 6px">
              {{ quotaDrawerAcc.quotaDetail.planName }}
            </span>
          </div>
          <span class="text-muted" style="font-size: 11px">
            更新时间：{{ fmtTime(quotaDrawerAcc.quotaDetail?.updatedAt || quotaDrawerAcc.updatedAt) }}
          </span>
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
        <div v-for="k in ['deviceId', 'machineId', 'deviceMid', 'installationId', 'devicePublicKey']" :key="k" class="field">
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
      <div class="modal-box">
        <div class="modal-header">
          <div class="modal-title">{{ channelMeta.name }} — 远程 Linux 无桌面登录</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="closeRemoteLogin">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="step-bar">
          <div class="step-item" :class="{ active: !activeLoginSession }">1. 绑定代理出口</div>
          <div class="step-item" :class="{ active: Boolean(activeLoginSession) }">2. 本地浏览器授权 / 账密</div>
          <div class="step-item">3. 服务器走代理换证</div>
        </div>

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
                else { loginForm.proxyMode = 'bound'; loginForm.proxyId = e.target.value; }
              }"
            >
              <option value="__direct__">服务器直连 (无代理)</option>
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
          <div v-else class="grid-2">
            <div class="field">
              <label>Access Token</label>
              <input v-model="loginForm.accessToken" type="password" class="input mono" placeholder="粘贴访问令牌直接入库" />
            </div>
            <div class="field">
              <label>Refresh Token（可选，用于自动续期）</label>
              <input v-model="loginForm.refreshToken" type="password" class="input mono" placeholder="可选 refreshToken" />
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

        <div v-if="!activeLoginSession" class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="closeRemoteLogin">取消</button>
          <button class="btn primary" :disabled="loginBusy" @click="startRemoteLogin">
            {{ loginBusy ? '正在通过代理发起...' : '开始远程登录' }}
          </button>
        </div>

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
          <div style="font-size: 13px; color: var(--accent); font-weight: 500; margin-bottom: 10px">
            {{ activeLoginSession.hint }}
          </div>
          <div v-if="activeLoginSession.authUrl" class="field">
            <label>官方授权链接（请在本地电脑浏览器点开完成登录）</label>
            <div class="row">
              <a :href="activeLoginSession.authUrl" target="_blank" class="btn primary sm">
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
            <span class="pill amber">状态：{{ activeLoginSession.status }}（Linux 后端正走代理轮询…）</span>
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
