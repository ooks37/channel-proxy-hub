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
const statusFilter = ref<'all' | 'enabled' | 'bound' | 'direct'>('all');
const showRemoteLogin = ref(false);
const showManualAdd = ref(false);
const rowBusyId = ref('');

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
  credentials: {} as Record<string, string>,
});

const filteredAccounts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.accounts.filter((a) => {
    if (statusFilter.value === 'enabled' && !a.enabled) return false;
    if (statusFilter.value === 'bound' && a.proxyMode !== 'bound') return false;
    if (statusFilter.value === 'direct' && a.proxyMode !== 'direct') return false;
    if (!q) return true;
    return (
      String(a.name || '').toLowerCase().includes(q) ||
      String(a.id || '').toLowerCase().includes(q)
    );
  });
});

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
    credentials: creds,
  };
  showManualAdd.value = true;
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
  rowBusyId.value = `${acc.id}:${activityId}`;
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
    rowBusyId.value = '';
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

async function copyUrl(url: string) {
  const ok = await copyToClipboard(url);
  emit('notify', ok ? '已复制授权链接' : '复制失败');
}

function fmtCooldownRemain(untilMs: number): string {
  const diffSec = Math.max(1, Math.ceil((untilMs - Date.now()) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  return `${Math.ceil(diffSec / 60)}m`;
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

    <div class="toolbar">
      <div class="segmented" role="tablist" aria-label="账号筛选">
        <button
          type="button"
          class="seg-btn"
          :class="{ active: statusFilter === 'all' }"
          @click="statusFilter = 'all'"
        >
          <span>全部</span>
          <span class="seg-count">{{ accounts.length }}</span>
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: statusFilter === 'bound' }"
          @click="statusFilter = 'bound'"
        >
          <span>已绑代理</span>
          <span class="seg-count">{{ accounts.filter((a) => a.proxyMode === 'bound').length }}</span>
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: statusFilter === 'direct' }"
          @click="statusFilter = 'direct'"
        >
          <span>直连</span>
          <span class="seg-count">{{ accounts.filter((a) => a.proxyMode === 'direct').length }}</span>
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: statusFilter === 'enabled' }"
          @click="statusFilter = 'enabled'"
        >
          <span>启用中</span>
          <span class="seg-count">{{ accounts.filter((a) => a.enabled).length }}</span>
        </button>
      </div>

      <div class="search-box">
        <Icon name="search" :size="14" class="search-icon" />
        <input
          v-model="searchQuery"
          class="input"
          placeholder="搜索账号名称或 ID..."
        />
      </div>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>账号 / 固化指纹</th>
            <th>全链路绑定代理</th>
            <th>剩余额度 / 到期 (FEFO)</th>
            <th>并发上限</th>
            <th>状态</th>
            <th style="width: 220px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="filteredAccounts.length === 0">
            <td colspan="6">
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
              <div style="font-weight: 600; color: var(--ink)">{{ acc.name }}</div>
              <div class="mono text-muted" style="font-size: 11px">{{ acc.id }}</div>
              <div
                v-if="acc.fingerprint?.deviceMid || acc.fingerprint?.deviceId"
                class="mono text-accent"
                style="font-size: 11px; margin-top: 2px"
              >
                指纹 {{ (acc.fingerprint.deviceMid || acc.fingerprint.deviceId).slice(0, 14) }}...
              </div>
            </td>
            <td style="min-width: 240px">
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
                {{ acc.proxyMode === 'bound' ? '全链路强绑已生效，绝不回退直连' : '当前为直连出口，可在「全局代理池」统一添加后直接绑定' }}
              </div>
            </td>
            <td class="tabular">
              <div style="font-weight: 700; color: var(--ink)">{{ formatNumber(acc.remainCredits) }}</div>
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
                  style="width: 58px; padding: 4px 6px; text-align: center"
                  :value="acc.maxConcurrency"
                  @change="onChangeMaxConcurrency(acc, Number(($event.target as HTMLInputElement).value))"
                />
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
              <div v-if="acc.lastError" class="text-rose" style="font-size: 11px; max-width: 190px; margin-top: 4px" :title="acc.lastError">
                {{ acc.lastError.slice(0, 56) }}
              </div>
            </td>
            <td>
              <div class="row" style="gap: 5px">
                <button
                  v-if="defaultCheckinActivityId"
                  class="btn success sm"
                  :disabled="rowBusyId !== ''"
                  @click="quickRunAccountActivity(acc, defaultCheckinActivityId, '签到')"
                >
                  {{ rowBusyId === `${acc.id}:${defaultCheckinActivityId}` ? '...' : '签到' }}
                </button>
                <button
                  v-if="defaultQuotaActivityId"
                  class="btn sm"
                  :disabled="rowBusyId !== ''"
                  @click="quickRunAccountActivity(acc, defaultQuotaActivityId, '查余额')"
                >
                  {{ rowBusyId === `${acc.id}:${defaultQuotaActivityId}` ? '...' : '查余额' }}
                </button>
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
              <button class="btn sm" @click="copyUrl(activeLoginSession.authUrl)">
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
