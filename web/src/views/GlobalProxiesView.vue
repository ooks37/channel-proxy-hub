<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
  (e: 'open-channel', channelId: string): void;
}>();

const proxies = ref<any[]>([]);
const singleUrl = ref('');
const singleLabel = ref('');
const batchText = ref('');
const testingId = ref('');
const testingAll = ref(false);
const searchQuery = ref('');
const protoFilter = ref<'all' | 'socks5h' | 'socks5' | 'http'>('all');

const filteredProxies = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return proxies.value.filter((px) => {
    if (protoFilter.value === 'socks5h' && px.protocol !== 'socks5h') return false;
    if (protoFilter.value === 'socks5' && px.protocol !== 'socks5') return false;
    if (protoFilter.value === 'http' && px.protocol !== 'http' && px.protocol !== 'https') return false;
    if (!q) return true;
    return (
      String(px.label || '').toLowerCase().includes(q) ||
      String(px.host || '').toLowerCase().includes(q) ||
      String(px.exitIp || '').toLowerCase().includes(q)
    );
  });
});

const socks5hCount = computed(() => proxies.value.filter((p) => p.protocol === 'socks5h').length);
const testedCount = computed(() => proxies.value.filter((p) => Boolean(p.exitIp)).length);
const totalBoundAccounts = computed(() =>
  proxies.value.reduce((s, p) => s + Number(p.boundCount || 0), 0)
);

async function loadProxies() {
  try {
    const res = await apiFetch('/api/proxies');
    proxies.value = res.proxies || [];
    emit('refresh-sidebar');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function addSingle() {
  if (!singleUrl.value.trim()) return;
  try {
    const res = await apiFetch('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({ url: singleUrl.value.trim(), label: singleLabel.value.trim() }),
    });
    singleUrl.value = '';
    singleLabel.value = '';
    emit('notify', res.reused ? '该代理地址已存在于全局池，已自动去重复用' : '代理节点已加入全局代理池，8 个专区均可直接绑定');
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function addBatch() {
  if (!batchText.value.trim()) return;
  try {
    const res = await apiFetch('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({ batchText: batchText.value }),
    });
    batchText.value = '';
    emit(
      'notify',
      `导入完成：新增 ${res.createdCount} 条，自动去重复用 ${res.reusedCount} 条`
    );
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function testProxy(px: any) {
  testingId.value = px.id;
  try {
    const res = await apiFetch(`/api/proxies/${px.id}/test`, { method: 'POST', body: '{}' });
    emit('notify', `连通通过！出口 IP: ${res.exitIp || '未知'} (${res.latencyMs}ms · ${res.protocol})`);
    await loadProxies();
  } catch (err: any) {
    emit('notify', `节点不通: ${err.message}`);
  } finally {
    testingId.value = '';
  }
}

async function testAllProxies() {
  if (!proxies.value.length) return;
  testingAll.value = true;
  try {
    const res = await apiFetch('/api/proxies/test-all', { method: 'POST', body: '{}' });
    emit('notify', `全池测速完成：连通 ${res.okCount} / ${res.total} 个节点`);
    await loadProxies();
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    testingAll.value = false;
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
                <span class="pill green">一次添加 · 8 舱共享调用</span>
                <span class="pill blue">原生 socks5h 远端 DNS</span>
              </div>
              <p class="page-desc">
                统一维护所有代理节点并自动去重；各反代专区账号直接选择绑定，对话、签到与活动全链路走该代理并支持断连 Fail-Closed 熔断。
              </p>
            </div>
          </div>

          <div class="header-actions">
            <button class="btn sm" style="height: 32px" @click="loadProxies">
              <Icon name="refresh" :size="14" />
              刷新列表
            </button>
            <button
              class="btn primary sm"
              style="height: 32px"
              :disabled="testingAll || !proxies.length"
              @click="testAllProxies"
            >
              <Icon name="zap" :size="14" />
              {{ testingAll ? '全池并发测速中...' : '一键全池测速' }}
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
            <span>已测速连通节点</span>
            <span class="pill blue">出口 IP 核验</span>
          </div>
          <div class="kpi-value text-accent">
            <span>{{ testedCount }}</span>
            <span class="kpi-sub">/ {{ proxies.length }}</span>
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

      <div class="grid-2" style="margin-bottom: 16px">
        <section class="panel" style="margin-bottom: 0">
          <div class="panel-header">
            <div>
              <div class="panel-title">添加单个代理节点</div>
              <div class="panel-subtitle">相同地址会自动去重复用，8 个反代专区立即可选</div>
            </div>
          </div>
          <div class="panel-body">
            <div class="field">
              <label>节点备注名</label>
              <input v-model="singleLabel" class="input" placeholder="如 HK-住宅ISP-01" />
            </div>
            <div class="field">
              <label>代理地址（强烈推荐 socks5h://user:pass@host:port）</label>
              <input v-model="singleUrl" class="input mono" placeholder="socks5h://user:pass@1.2.3.4:1080" />
            </div>
            <button class="btn primary sm" @click="addSingle">
              <Icon name="plus" :size="13" />
              加入全局代理池
            </button>
          </div>
        </section>

        <section class="panel" style="margin-bottom: 0">
          <div class="panel-header">
            <div>
              <div class="panel-title">批量导入代理节点</div>
              <div class="panel-subtitle">每行一条：代理地址 [可选备注]，重复地址自动去重</div>
            </div>
          </div>
          <div class="panel-body">
            <textarea
              v-model="batchText"
              rows="4"
              class="textarea mono"
              placeholder="socks5h://u1:p1@1.1.1.1:1080 HK-ISP-1&#10;http://u2:p2@2.2.2.2:8080 US-ISP-2"
            ></textarea>
            <div style="margin-top: 12px">
              <button class="btn success sm" @click="addBatch">
                <Icon name="upload" :size="13" />
                批量入库（自动去重）
              </button>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="toolbar">
          <div class="segmented" role="tablist">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: protoFilter === 'all' }"
              @click="protoFilter = 'all'"
            >
              <span>全部</span>
              <span class="seg-count">{{ proxies.length }}</span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: protoFilter === 'socks5h' }"
              @click="protoFilter = 'socks5h'"
            >
              <span>socks5h</span>
              <span class="seg-count">{{ socks5hCount }}</span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: protoFilter === 'socks5' }"
              @click="protoFilter = 'socks5'"
            >
              <span>socks5</span>
              <span class="seg-count">{{ proxies.filter((p) => p.protocol === 'socks5').length }}</span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: protoFilter === 'http' }"
              @click="protoFilter = 'http'"
            >
              <span>http(s)</span>
              <span class="seg-count">{{ proxies.filter((p) => p.protocol === 'http' || p.protocol === 'https').length }}</span>
            </button>
          </div>

          <div class="search-box">
            <Icon name="search" :size="14" class="search-icon" />
            <input v-model="searchQuery" class="input" placeholder="搜索备注、主机或出口 IP..." />
          </div>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>备注 / 协议</th>
                <th>代理主机与端口</th>
                <th>出口 IP / 延迟</th>
                <th>已绑定调用方（跨专区实时追踪）</th>
                <th style="width: 175px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!filteredProxies.length">
                <td colspan="5">
                  <div class="empty-state">
                    <div class="empty-icon"><Icon name="shield" :size="20" /></div>
                    <div class="empty-title">
                      {{ proxies.length === 0 ? '全局代理池为空' : '当前筛选无匹配节点' }}
                    </div>
                    <div class="empty-desc">
                      在上方一次性添加 socks5h / http 代理节点后，左侧 8 个独立反代专区均可直接下拉绑定，无需重复录入。
                    </div>
                  </div>
                </td>
              </tr>
              <tr v-for="px in filteredProxies" :key="px.id">
                <td>
                  <div class="row" style="gap: 8px">
                    <strong style="color: var(--ink)">{{ px.label }}</strong>
                    <span class="pill" :class="px.protocol === 'socks5h' ? 'green' : 'blue'">
                      {{ px.protocol }}
                    </span>
                  </div>
                </td>
                <td class="mono tabular">{{ px.host }}:{{ px.port }}</td>
                <td class="tabular">
                  <span v-if="px.exitIp" class="mono text-emerald" style="font-weight: 600">
                    {{ px.exitIp }} ({{ px.latencyMs }}ms)
                  </span>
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
                  <div class="row" style="gap: 6px">
                    <button class="btn sm" :disabled="testingId === px.id" @click="testProxy(px)">
                      {{ testingId === px.id ? '探测中...' : '测出口 IP' }}
                    </button>
                    <button class="btn sm danger" @click="delProxy(px)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </div>
</template>
