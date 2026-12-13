<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
  (e: 'open-channel', channelId: string): void;
}>();

type ProxyProtocol = 'socks5h' | 'socks5' | 'http' | 'https' | 'socks4';

const PROTOCOLS: Array<{ id: ProxyProtocol; label: string; hint: string }> = [
  { id: 'socks5h', label: 'SOCKS5H', hint: '推荐 · 远端DNS' },
  { id: 'socks5', label: 'SOCKS5', hint: '自动升级远端DNS' },
  { id: 'http', label: 'HTTP', hint: '常见代理' },
  { id: 'https', label: 'HTTPS', hint: 'TLS 代理' },
  { id: 'socks4', label: 'SOCKS4', hint: '旧版协议' },
];

const proxies = ref<any[]>([]);
const addMode = ref<'single' | 'batch'>('single');
const addBusy = ref(false);
const showPassword = ref(false);

const addForm = ref({
  protocol: 'socks5h' as ProxyProtocol,
  host: '',
  port: '' as string | number,
  username: '',
  password: '',
  label: '',
  groupTag: '',
});

const batchProtocol = ref<ProxyProtocol>('socks5h');
const batchGroup = ref('');
const batchText = ref('');

const testingId = ref('');
const testingAll = ref(false);
const searchQuery = ref('');
const protoFilter = ref<'all' | 'socks5h' | 'socks5' | 'socks4' | 'http' | 'failed'>('all');
const selectedIds = ref<Set<string>>(new Set());
const autoProbeEnabled = ref(false);
let autoProbeTimer: ReturnType<typeof setInterval> | null = null;

// Online edit proxy modal
const showEditModal = ref(false);
const editForm = ref({
  id: '',
  label: '',
  groupTag: '',
  protocol: 'socks5h' as ProxyProtocol,
  host: '',
  port: 1080,
  username: '',
  password: '',
});

const previewUrl = computed(() => {
  const host = addForm.value.host.trim();
  const port = String(addForm.value.port ?? '').trim();
  if (!host) return '';
  const auth = addForm.value.username.trim()
    ? `${addForm.value.username.trim()}${addForm.value.password ? ':***' : ''}@`
    : '';
  return `${addForm.value.protocol}://${auth}${host}${port ? ':' + port : ''}`;
});

const canAddSingle = computed(() => {
  const host = addForm.value.host.trim();
  const port = Number(addForm.value.port);
  return Boolean(host) && Number.isInteger(port) && port >= 1 && port <= 65535 && !addBusy.value;
});

/** Smart paste: if user pastes full URL or ip:port:user:pass into IP box, auto-fill all 5 fields! */
function onSmartPasteHost(e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text')?.trim() || '';
  if (!text || (!text.includes(':') && !text.includes('@'))) return;

  // Case 1: full URL proto://user:pass@host:port
  if (text.includes('://')) {
    try {
      const u = new URL(text);
      const p = u.protocol.replace(/:$/, '').toLowerCase() as ProxyProtocol;
      if (['socks5h', 'socks5', 'socks4', 'http', 'https'].includes(p)) {
        e.preventDefault();
        addForm.value.protocol = p;
        addForm.value.host = u.hostname;
        addForm.value.port = u.port || (p === 'https' ? '443' : p.startsWith('socks') ? '1080' : '80');
        addForm.value.username = u.username ? decodeURIComponent(u.username) : '';
        addForm.value.password = u.password ? decodeURIComponent(u.password) : '';
        emit('notify', '已自动识别并拆分协议、IP、端口与账密');
        return;
      }
    } catch {
      // fall through
    }
  }

  // Case 2: user:pass@host:port
  if (text.includes('@')) {
    const [authPart, addrPart] = text.split('@');
    const addrParts = (addrPart || '').split(':');
    if (addrParts.length === 2 && /^\d{1,5}$/.test(addrParts[1])) {
      e.preventDefault();
      const [u, ...pRest] = authPart.split(':');
      addForm.value.host = addrParts[0].trim();
      addForm.value.port = addrParts[1].trim();
      addForm.value.username = u.trim();
      addForm.value.password = pRest.join(':');
      emit('notify', '已自动识别并拆分 IP、端口与账密');
      return;
    }
  }

  // Case 3: ip:port:user:pass or ip:port
  const parts = text.split(':');
  if (parts.length >= 4 && /^\d{1,5}$/.test(parts[1])) {
    e.preventDefault();
    addForm.value.host = parts[0].trim();
    addForm.value.port = parts[1].trim();
    addForm.value.username = parts[2].trim();
    addForm.value.password = parts.slice(3).join(':');
    emit('notify', '已自动识别 ip:port:user:pass 并填入各输入框');
  } else if (parts.length === 2 && /^\d{1,5}$/.test(parts[1])) {
    e.preventDefault();
    addForm.value.host = parts[0].trim();
    addForm.value.port = parts[1].trim();
    emit('notify', '已自动拆分 IP 与端口');
  }
}

const filteredProxies = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return proxies.value.filter((px) => {
    if (protoFilter.value === 'socks5h' && px.protocol !== 'socks5h') return false;
    if (protoFilter.value === 'socks5' && px.protocol !== 'socks5') return false;
    if (protoFilter.value === 'socks4' && px.protocol !== 'socks4') return false;
    if (protoFilter.value === 'http' && px.protocol !== 'http' && px.protocol !== 'https') return false;
    if (protoFilter.value === 'failed' && px.probeOk !== false) return false;
    if (!q) return true;
    return (
      String(px.label || '').toLowerCase().includes(q) ||
      String(px.groupTag || '').toLowerCase().includes(q) ||
      String(px.host || '').toLowerCase().includes(q) ||
      String(px.exitIp || '').toLowerCase().includes(q) ||
      String(px.exitRegion || '').toLowerCase().includes(q)
    );
  });
});

const socks5hCount = computed(() => proxies.value.filter((p) => p.protocol === 'socks5h').length);
const testedCount = computed(() => proxies.value.filter((p) => p.probeOk === true).length);
const failedCount = computed(() => proxies.value.filter((p) => p.probeOk === false).length);
const totalBoundAccounts = computed(() =>
  proxies.value.reduce((s, p) => s + Number(p.boundCount || 0), 0)
);

const allFilteredSelected = computed(
  () =>
    filteredProxies.value.length > 0 &&
    filteredProxies.value.every((p) => selectedIds.value.has(p.id))
);

function toggleSelectAll() {
  const next = new Set(selectedIds.value);
  if (allFilteredSelected.value) {
    for (const p of filteredProxies.value) next.delete(p.id);
  } else {
    for (const p of filteredProxies.value) next.add(p.id);
  }
  selectedIds.value = next;
}

function toggleSelectOne(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

function toggleAutoProbe() {
  if (autoProbeTimer) {
    clearInterval(autoProbeTimer);
    autoProbeTimer = null;
  }
  if (autoProbeEnabled.value) {
    autoProbeTimer = setInterval(() => {
      void testAllProxies();
    }, 10 * 60_000);
    emit('notify', '已开启每 10 分钟定时代理测速巡检');
  }
}

onUnmounted(() => {
  if (autoProbeTimer) clearInterval(autoProbeTimer);
});

async function loadProxies() {
  try {
    const res = await apiFetch('/api/proxies');
    proxies.value = res.proxies || [];
    emit('refresh-sidebar');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function addSingle(probeAfter = false) {
  if (!canAddSingle.value) {
    emit('notify', '请填写有效的 IP/主机 与 端口 (1~65535)');
    return;
  }
  addBusy.value = true;
  try {
    const res = await apiFetch('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({
        protocol: addForm.value.protocol,
        host: addForm.value.host.trim(),
        port: Number(addForm.value.port),
        username: addForm.value.username.trim() || undefined,
        password: addForm.value.password || undefined,
        label: addForm.value.label.trim() || undefined,
        groupTag: addForm.value.groupTag.trim() || undefined,
      }),
    });
    const createdProxy = res.proxy;
    addForm.value.host = '';
    addForm.value.port = '';
    addForm.value.username = '';
    addForm.value.password = '';
    addForm.value.label = '';
    emit('notify', res.reused ? '该代理节点已存在，已自动复用' : '代理节点已加入全局代理池，所有专区均可直接绑定');
    await loadProxies();
    if (probeAfter && createdProxy?.id) {
      await testProxy(createdProxy);
    }
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    addBusy.value = false;
  }
}

async function addBatch() {
  if (!batchText.value.trim()) return;
  addBusy.value = true;
  try {
    const res = await apiFetch('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({
        batchText: batchText.value,
        defaultProtocol: batchProtocol.value,
        groupTag: batchGroup.value.trim(),
      }),
    });
    batchText.value = '';
    const errNote = res.errors?.length ? `，忽略 ${res.errors.length} 条格式无效` : '';
    emit('notify', `导入完成：新增 ${res.createdCount} 条，自动复用 ${res.reusedCount} 条${errNote}`);
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    addBusy.value = false;
  }
}

function openEditProxy(px: any) {
  editForm.value = {
    id: px.id,
    label: px.label,
    groupTag: px.groupTag || '',
    protocol: px.protocol,
    host: px.host,
    port: px.port,
    username: px.username || '',
    password: px.password || '',
  };
  showEditModal.value = true;
}

async function saveEditedProxy() {
  try {
    await apiFetch(`/api/proxies/${editForm.value.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        label: editForm.value.label.trim(),
        groupTag: editForm.value.groupTag.trim(),
        protocol: editForm.value.protocol,
        host: editForm.value.host.trim(),
        port: Number(editForm.value.port),
        username: editForm.value.username.trim() || null,
        password: editForm.value.password || null,
      }),
    });
    showEditModal.value = false;
    emit('notify', '代理节点已在线更新（已自动热驱逐旧连接池，不断开已绑账号）');
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function testProxy(px: any) {
  testingId.value = px.id;
  try {
    const res = await apiFetch(`/api/proxies/${px.id}/test`, { method: 'POST', body: '{}' });
    emit('notify', `连通通过！出口 IP: ${res.exitIp || '未知'} (${res.exitRegion || ''} · ${res.latencyMs}ms)`);
  } catch (err: any) {
    emit('notify', `节点不通: ${err.message}`);
  } finally {
    testingId.value = '';
    await loadProxies();
  }
}

async function testAllProxies() {
  if (!proxies.value.length) return;
  testingAll.value = true;
  try {
    const res = await apiFetch('/api/proxies/test-all', { method: 'POST', body: '{}' });
    const fails = (res.results || []).filter((r: any) => !r.ok);
    const failHint = fails.length ? `（失败 ${fails.length} 个：${fails[0].label} - ${fails[0].error}）` : '';
    emit('notify', `全池测速完成：连通 ${res.okCount} / ${res.total} 个节点${failHint}`);
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    testingAll.value = false;
  }
}

async function batchDeleteSelected(onlyFailed = false) {
  if (onlyFailed) {
    if (!failedCount.value) return;
    if (!confirm(`确认一键清理 ${failedCount.value} 个测速失败节点？`)) return;
  } else {
    if (!selectedIds.value.size) return;
    if (!confirm(`确认批量删除已勾选的 ${selectedIds.value.size} 个代理节点？`)) return;
  }
  try {
    const res = await apiFetch('/api/proxies/batch-delete', {
      method: 'POST',
      body: JSON.stringify(
        onlyFailed ? { onlyFailed: true } : { proxyIds: Array.from(selectedIds.value) }
      ),
    });
    selectedIds.value = new Set();
    emit('notify', `已清理 ${res.deletedCount} 个代理节点`);
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function delProxy(px: any) {
  const warn =
    px.boundCount > 0
      ? `该节点目前被 ${px.boundCount} 个账号绑定！删除后这些账号会立即触发 Fail-Closed 熔断（绝不回退本机直连），确认删除 ${px.label}？`
      : `确认从全局代理池删除节点 ${px.label}？`;
  if (!confirm(warn)) return;
  try {
    await apiFetch(`/api/proxies/${px.id}`, { method: 'DELETE' });
    emit('notify', '代理节点已删除');
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function copyProxyUrl(px: any) {
  const ok = await copyToClipboard(px.url);
  emit('notify', ok ? `已复制代理地址 ${px.label}` : '复制失败');
}

function latencyTierClass(ms?: number | null): string {
  if (ms == null) return 'text-muted';
  if (ms < 300) return 'text-emerald';
  if (ms < 1000) return 'text-amber';
  return 'text-rose';
}

function fmtCheckedTime(ms?: number | null): string {
  if (!ms) return '未测速';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

onMounted(loadProxies);
</script>

<template>
  <div style="--pod-accent: #047857; --pod-tint: #ecfdf5">
    <header class="page-header" style="padding-bottom: 16px">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              style="background: #d1fae5; color: #047857; border-color: #a7f3d0"
            >
              <Icon name="shield" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">全局代理池</h1>
                <span class="pill green">一次添加 · 全站共享</span>
                <span class="pill blue">真实 GeoIP 归属地</span>
              </div>
              <p class="page-desc">
                选择协议并填写 IP / 端口 / 账密即可入库（也支持直接粘贴整串自动拆分），所有反代专区统一调用且严格 Fail-Closed。
              </p>
            </div>
          </div>

          <div class="header-actions">
            <label class="row" style="font-size: 12px; color: var(--muted); cursor: pointer">
              <input v-model="autoProbeEnabled" type="checkbox" @change="toggleAutoProbe" />
              <span>定时巡检(10m)</span>
            </label>
            <button v-if="failedCount > 0" class="btn danger sm" style="height: 32px" @click="batchDeleteSelected(true)">
              清理失效 ({{ failedCount }})
            </button>
            <button class="btn sm" style="height: 32px" @click="loadProxies">
              <Icon name="refresh" :size="14" />
              刷新
            </button>
            <button
              class="btn primary sm"
              style="height: 32px"
              :disabled="testingAll || !proxies.length"
              @click="testAllProxies"
            >
              <Icon name="zap" :size="14" />
              {{ testingAll ? '测速中...' : '一键全池测速' }}
            </button>
          </div>
        </div>
      </div>
    </header>

    <div class="workspace-body">
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">
            <span>全局代理总数</span>
            <span class="pill">自动去重</span>
          </div>
          <div class="kpi-value">{{ proxies.length }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">
            <span>socks5h 远端 DNS</span>
            <span class="pill green">防 DNS 泄漏</span>
          </div>
          <div class="kpi-value text-emerald">{{ socks5hCount }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">
            <span>连通 / 失效节点</span>
            <span class="pill blue">GeoIP 核验</span>
          </div>
          <div class="kpi-value text-accent">
            <span class="text-emerald">{{ testedCount }}</span>
            <span class="kpi-sub">/ <span class="text-rose">{{ failedCount }} 失效</span></span>
          </div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">
            <span>跨专区已绑定账号</span>
            <span class="pill amber">Fail-Closed</span>
          </div>
          <div class="kpi-value text-amber">{{ totalBoundAccounts }}</div>
        </div>
      </div>

      <!-- Redesigned Clean Structured Proxy Add Panel -->
      <section class="panel" style="margin-bottom: 16px">
        <div class="panel-header" style="flex-wrap: wrap; gap: 10px">
          <div class="row" style="gap: 10px; flex-wrap: wrap">
            <div class="panel-title">添加代理节点</div>
            <div class="segmented" role="tablist">
              <button
                type="button"
                class="seg-btn"
                :class="{ active: addMode === 'single' }"
                @click="addMode = 'single'"
              >
                <span>快捷单条添加</span>
              </button>
              <button
                type="button"
                class="seg-btn"
                :class="{ active: addMode === 'batch' }"
                @click="addMode = 'batch'"
              >
                <span>批量导入 (支持 ip:port:user:pass)</span>
              </button>
            </div>
          </div>
          <span v-if="addMode === 'single' && previewUrl" class="pill mono" style="font-size: 11px">
            预览：{{ previewUrl }}
          </span>
        </div>

        <!-- Mode 1: Clean Structured Form (Protocol + IP + Port + Username + Password) -->
        <div v-if="addMode === 'single'" class="panel-body">
          <!-- Step 1: Visual Protocol Picker -->
          <div style="margin-bottom: 14px">
            <label style="display: block; font-size: 12px; font-weight: 600; color: var(--ink-secondary); margin-bottom: 6px">
              1. 选择代理协议
            </label>
            <div class="proto-picker">
              <button
                v-for="p in PROTOCOLS"
                :key="p.id"
                type="button"
                class="proto-chip"
                :class="{ active: addForm.protocol === p.id }"
                @click="addForm.protocol = p.id"
              >
                <strong class="mono">{{ p.label }}</strong>
                <span>{{ p.hint }}</span>
              </button>
            </div>
          </div>

          <!-- Step 2: IP + Port + Username + Password in one crisp row -->
          <div class="proxy-form-grid">
            <div class="field" style="margin-bottom: 0">
              <label>IP / 域名 <span class="text-rose">*</span></label>
              <input
                v-model="addForm.host"
                class="input mono"
                placeholder="如 1.2.3.4（可直接粘贴整串自动拆分）"
                @paste="onSmartPasteHost"
                @keydown.enter.prevent="addSingle(false)"
              />
            </div>

            <div class="field" style="margin-bottom: 0">
              <label>端口 <span class="text-rose">*</span></label>
              <input
                v-model="addForm.port"
                type="number"
                min="1"
                max="65535"
                class="input mono tabular"
                placeholder="如 1080"
                @keydown.enter.prevent="addSingle(false)"
              />
            </div>

            <div class="field" style="margin-bottom: 0">
              <label>代理账号（无密码可留空）</label>
              <input
                v-model="addForm.username"
                class="input mono"
                autocomplete="off"
                placeholder="可选 username"
                @keydown.enter.prevent="addSingle(false)"
              />
            </div>

            <div class="field" style="margin-bottom: 0">
              <label>代理密码（无密码可留空）</label>
              <div class="row" style="gap: 4px">
                <input
                  v-model="addForm.password"
                  :type="showPassword ? 'text' : 'password'"
                  class="input mono"
                  style="flex: 1"
                  autocomplete="new-password"
                  placeholder="可选 password"
                  @keydown.enter.prevent="addSingle(false)"
                />
                <button
                  type="button"
                  class="btn ghost sm"
                  style="padding: 0 8px; height: 34px"
                  @click="showPassword = !showPassword"
                >
                  {{ showPassword ? '隐藏' : '显示' }}
                </button>
              </div>
            </div>
          </div>

          <!-- Step 3: Optional Note / Group + Submit Actions -->
          <div
            class="row"
            style="
              justify-content: space-between;
              align-items: flex-end;
              gap: 10px;
              flex-wrap: wrap;
              margin-top: 12px;
              padding-top: 12px;
              border-top: 1px dashed var(--border);
            "
          >
            <div class="row" style="gap: 8px; flex: 1; min-width: 260px; flex-wrap: wrap">
              <input
                v-model="addForm.label"
                class="input"
                style="width: 190px; font-size: 12px; padding: 6px 10px"
                placeholder="备注名（可选，如 香港住宅-1）"
              />
              <input
                v-model="addForm.groupTag"
                class="input"
                style="width: 150px; font-size: 12px; padding: 6px 10px"
                placeholder="分组（可选，如 香港）"
              />
            </div>
            <div class="row" style="gap: 8px">
              <button
                type="button"
                class="btn sm"
                :disabled="!canAddSingle"
                @click="addSingle(false)"
              >
                <Icon name="plus" :size="13" />
                仅加入代理池
              </button>
              <button
                type="button"
                class="btn primary sm"
                :disabled="!canAddSingle"
                @click="addSingle(true)"
              >
                <Icon name="zap" :size="13" />
                {{ addBusy ? '添加中...' : '加入并立即测速' }}
              </button>
            </div>
          </div>
        </div>

        <!-- Mode 2: Smart Batch Import -->
        <div v-else class="panel-body">
          <div class="row" style="gap: 10px; margin-bottom: 10px; flex-wrap: wrap">
            <div class="row" style="gap: 6px">
              <span style="font-size: 12px; color: var(--muted)">默认协议（省略协议头时自动补全）：</span>
              <select v-model="batchProtocol" class="select" style="width: 145px; padding: 5px 8px; font-size: 12px">
                <option v-for="p in PROTOCOLS" :key="p.id" :value="p.id">{{ p.label }} ({{ p.hint }})</option>
              </select>
            </div>
            <input
              v-model="batchGroup"
              class="input"
              style="width: 170px; font-size: 12px; padding: 5px 10px"
              placeholder="统一分组标签（可选）"
            />
          </div>
          <textarea
            v-model="batchText"
            rows="4"
            class="textarea mono"
            placeholder="每行一条，支持以下任意格式（自动识别并去重）：&#10;1.2.3.4:1080:user1:pass1 HK-住宅1&#10;user2:pass2@5.6.7.8:8080 US-独享&#10;11.22.33.44:1080&#10;socks5h://u:p@9.9.9.9:1080 节点备注"
          ></textarea>
          <div class="row" style="justify-content: flex-end; margin-top: 10px">
            <button class="btn primary sm" :disabled="addBusy || !batchText.trim()" @click="addBatch">
              <Icon name="upload" :size="13" />
              {{ addBusy ? '导入中...' : '批量入库（自动去重）' }}
            </button>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="toolbar" style="flex-wrap: wrap; gap: 8px">
          <div class="segmented" role="tablist">
            <button type="button" class="seg-btn" :class="{ active: protoFilter === 'all' }" @click="protoFilter = 'all'">
              <span>全部</span>
              <span class="seg-count">{{ proxies.length }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: protoFilter === 'socks5h' }" @click="protoFilter = 'socks5h'">
              <span>socks5h</span>
              <span class="seg-count">{{ socks5hCount }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: protoFilter === 'socks5' }" @click="protoFilter = 'socks5'">
              <span>socks5</span>
              <span class="seg-count">{{ proxies.filter((p) => p.protocol === 'socks5').length }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: protoFilter === 'socks4' }" @click="protoFilter = 'socks4'">
              <span>socks4</span>
              <span class="seg-count">{{ proxies.filter((p) => p.protocol === 'socks4').length }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: protoFilter === 'http' }" @click="protoFilter = 'http'">
              <span>http(s)</span>
              <span class="seg-count">{{ proxies.filter((p) => p.protocol === 'http' || p.protocol === 'https').length }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: protoFilter === 'failed' }" @click="protoFilter = 'failed'">
              <span>测速失败</span>
              <span class="seg-count">{{ failedCount }}</span>
            </button>
          </div>

          <div class="row" style="gap: 8px">
            <button v-if="selectedIds.size > 0" class="btn danger sm" @click="batchDeleteSelected(false)">
              批量删除选中 ({{ selectedIds.size }})
            </button>
            <div class="search-box">
              <Icon name="search" :size="14" class="search-icon" />
              <input v-model="searchQuery" class="input" placeholder="搜索备注、分组、主机、地区或出口 IP..." />
            </div>
          </div>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th style="width: 34px">
                  <input type="checkbox" :checked="allFilteredSelected" @change="toggleSelectAll" />
                </th>
                <th>备注 / 协议 / 分组</th>
                <th>代理主机与端口</th>
                <th>出口 IP / GeoIP 归属地 / 延迟</th>
                <th>已绑定调用方（跨专区实时追踪）</th>
                <th style="width: 225px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!filteredProxies.length">
                <td colspan="6">
                  <div class="empty-state">
                    <div class="empty-icon"><Icon name="shield" :size="20" /></div>
                    <div class="empty-title">
                      {{ proxies.length === 0 ? '全局代理池为空' : '当前筛选无匹配节点' }}
                    </div>
                    <div class="empty-desc">
                      在上方选择代理协议并填写 IP、端口、账密后，所有独立反代专区均可直接绑定使用。
                    </div>
                  </div>
                </td>
              </tr>
              <tr v-for="px in filteredProxies" :key="px.id">
                <td>
                  <input type="checkbox" :checked="selectedIds.has(px.id)" @change="toggleSelectOne(px.id)" />
                </td>
                <td>
                  <div class="row" style="gap: 6px; flex-wrap: wrap">
                    <strong style="color: var(--ink)">{{ px.label }}</strong>
                    <span class="pill" :class="px.protocol === 'socks5h' ? 'green' : 'blue'">
                      {{ px.protocol }}
                    </span>
                    <span v-if="px.groupTag" class="pill purple">{{ px.groupTag }}</span>
                    <span v-if="px.hasAuth" class="pill" title="已配置账号密码鉴权">🔒账密</span>
                  </div>
                </td>
                <td class="mono tabular">{{ px.host }}:{{ px.port }}</td>
                <td class="tabular">
                  <template v-if="px.probeOk === false">
                    <span class="pill red">测速失败</span>
                    <div class="text-rose" style="font-size: 11px; margin-top: 3px" :title="px.lastError">
                      {{ (px.lastError || '连接失败').slice(0, 46) }} · {{ fmtCheckedTime(px.lastCheckedAt) }}
                    </div>
                  </template>
                  <template v-else-if="px.exitIp">
                    <div class="row" style="gap: 6px">
                      <span class="mono" style="font-weight: 700; color: var(--ink)">{{ px.exitIp }}</span>
                      <span class="mono" :class="latencyTierClass(px.latencyMs)" style="font-weight: 700">
                        {{ px.latencyMs }}ms
                      </span>
                    </div>
                    <div class="text-muted" style="font-size: 11px; margin-top: 2px">
                      {{ px.exitRegion || '连通正常' }} · {{ fmtCheckedTime(px.lastCheckedAt) }}
                    </div>
                  </template>
                  <span v-else class="text-muted">未测速</span>
                </td>
                <td>
                  <div v-if="px.boundAccounts?.length" class="row" style="gap: 5px">
                    <button
                      v-for="b in px.boundAccounts"
                      :key="b.id"
                      type="button"
                      class="pill"
                      style="cursor: pointer"
                      :style="{
                        background: getChannelBrand(b.channelId).bg,
                        color: getChannelBrand(b.channelId).color,
                        borderColor: getChannelBrand(b.channelId).border,
                      }"
                      :title="`点击跳转到 ${b.channelName}`"
                      @click="emit('open-channel', b.channelId)"
                    >
                      {{ b.channelName }} · {{ b.name }}
                    </button>
                  </div>
                  <span v-else class="text-muted" style="font-size: 12px">空闲未绑定</span>
                </td>
                <td>
                  <div class="row" style="gap: 5px; flex-wrap: nowrap">
                    <button class="btn sm" :disabled="testingId === px.id" @click="testProxy(px)">
                      {{ testingId === px.id ? '探测中...' : '测速' }}
                    </button>
                    <button class="btn sm" @click="openEditProxy(px)">编辑</button>
                    <button class="btn ghost sm" title="复制完整代理 URL" @click="copyProxyUrl(px)">
                      <Icon name="copy" :size="12" />
                    </button>
                    <button class="btn sm danger" @click="delProxy(px)">删</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- Online Edit Proxy Modal -->
    <div v-if="showEditModal" class="modal-mask" @click.self="showEditModal = false">
      <div class="modal-box" style="max-width: 520px">
        <div class="modal-header">
          <div class="modal-title">在线编辑代理节点（保持已绑定账号不断开）</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showEditModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>备注名称</label>
            <input v-model="editForm.label" class="input" />
          </div>
          <div class="field">
            <label>分组标签 (可选)</label>
            <input v-model="editForm.groupTag" class="input" placeholder="如 香港住宅" />
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>协议</label>
            <select v-model="editForm.protocol" class="select">
              <option value="socks5h">socks5h (远端 DNS)</option>
              <option value="socks5">socks5</option>
              <option value="socks4">socks4</option>
              <option value="http">http</option>
              <option value="https">https</option>
            </select>
          </div>
          <div class="field">
            <label>端口</label>
            <input v-model.number="editForm.port" type="number" min="1" max="65535" class="input tabular" />
          </div>
        </div>
        <div class="field">
          <label>主机地址 (Host / IP)</label>
          <input v-model="editForm.host" class="input mono" />
        </div>
        <div class="grid-2">
          <div class="field">
            <label>用户名 (可选，留空无鉴权)</label>
            <input v-model="editForm.username" class="input mono" />
          </div>
          <div class="field">
            <label>密码 (可选)</label>
            <input v-model="editForm.password" type="password" class="input mono" />
          </div>
        </div>
        <div class="row" style="justify-content: flex-end; margin-top: 12px">
          <button class="btn" @click="showEditModal = false">取消</button>
          <button class="btn primary" @click="saveEditedProxy">保存并热更新连接池</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.proto-picker {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}
.proto-chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 11px;
  border-radius: 10px;
  border: 1.5px solid var(--border);
  background: var(--surface);
  cursor: pointer;
  transition: all 0.15s ease;
  text-align: left;
}
.proto-chip:hover {
  border-color: var(--accent);
  background: var(--surface-subtle);
}
.proto-chip.active {
  border-color: #047857;
  background: #ecfdf5;
  box-shadow: 0 0 0 2px rgba(4, 120, 87, 0.12);
}
.proto-chip strong {
  font-size: 13px;
  color: var(--ink);
}
.proto-chip.active strong {
  color: #047857;
}
.proto-chip span {
  font-size: 11px;
  color: var(--muted);
}
.proxy-form-grid {
  display: grid;
  grid-template-columns: minmax(190px, 1.4fr) minmax(100px, 0.65fr) minmax(140px, 1fr) minmax(170px, 1.2fr);
  gap: 10px;
  align-items: end;
}
@media (max-width: 900px) {
  .proto-picker {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .proxy-form-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 560px) {
  .proto-picker,
  .proxy-form-grid {
    grid-template-columns: 1fr;
  }
}
</style>
