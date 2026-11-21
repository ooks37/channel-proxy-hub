<script setup lang="ts">
import { ref, onMounted, onUnmounted, nextTick } from 'vue';
import * as echarts from 'echarts';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard, formatNumber } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
  (e: 'open-channel', channelId: string): void;
}>();

const activeTab = ref<'reports' | 'import' | 'endpoints'>('reports');
const data = ref<any>(null);
const loading = ref(false);
const importJsonText = ref('');
const importing = ref(false);
const importResult = ref<any>(null);
const copiedId = ref('');

const trendEl = ref<HTMLElement | null>(null);
const dailyEl = ref<HTMLElement | null>(null);
let trendChart: echarts.ECharts | null = null;
let dailyChart: echarts.ECharts | null = null;

const origin = typeof window !== 'undefined' ? window.location.origin : '';

function disposeCharts() {
  trendChart?.dispose();
  dailyChart?.dispose();
  trendChart = dailyChart = null;
}

function handleResize() {
  trendChart?.resize();
  dailyChart?.resize();
}

async function loadOverview() {
  loading.value = true;
  try {
    data.value = await apiFetch('/api/global/overview');
    if (activeTab.value === 'reports') {
      await nextTick();
      renderCharts();
    }
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loading.value = false;
  }
}

async function switchTab(tab: 'reports' | 'import' | 'endpoints') {
  activeTab.value = tab;
  if (tab === 'reports') {
    await nextTick();
    renderCharts();
  } else {
    disposeCharts();
  }
}

function renderCharts() {
  if (!data.value) return;
  disposeCharts();

  const lightTooltip = {
    backgroundColor: '#FFFFFF',
    borderColor: '#E2E8F0',
    borderWidth: 1,
    textStyle: { color: '#0F172A', fontSize: 12 },
    extraCssText: 'box-shadow: 0 8px 24px -6px rgba(15,23,42,0.12); border-radius: 8px;',
  };

  if (trendEl.value) {
    trendChart = echarts.init(trendEl.value);
    const h = data.value.hourly24h || [];
    trendChart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', ...lightTooltip },
      legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 0, left: 'center', itemGap: 20 },
      grid: { left: 52, right: 56, top: 52, bottom: 26 },
      xAxis: {
        type: 'category',
        data: h.map((x: any) => x.hourKey.slice(11)),
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisLabel: { color: '#64748B', fontSize: 11 },
      },
      yAxis: [
        {
          type: 'value',
          name: 'Tokens',
          nameGap: 14,
          nameTextStyle: { color: '#64748B', fontSize: 11 },
          axisLabel: { color: '#64748B', fontSize: 11 },
          splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
        },
        {
          type: 'value',
          name: '缓存命中%',
          nameGap: 14,
          max: 100,
          nameTextStyle: { color: '#64748B', fontSize: 11 },
          axisLabel: { color: '#64748B', fontSize: 11, formatter: '{value}%' },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: '全站 Token 消耗',
          type: 'line',
          smooth: true,
          symbolSize: 5,
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(29, 78, 216, 0.16)' },
              { offset: 1, color: 'rgba(29, 78, 216, 0.01)' },
            ]),
          },
          itemStyle: { color: '#1D4ED8' },
          lineStyle: { width: 2.2 },
          data: h.map((x: any) => x.totalTokens),
        },
        {
          name: '综合缓存命中率',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 5,
          itemStyle: { color: '#059669' },
          lineStyle: { width: 2 },
          data: h.map((x: any) => Math.round((x.cacheHitRate || 0) * 100)),
        },
      ],
    });
  }

  if (dailyEl.value) {
    dailyChart = echarts.init(dailyEl.value);
    const d = data.value.daily30d || [];
    dailyChart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', ...lightTooltip },
      grid: { left: 52, right: 16, top: 20, bottom: 26 },
      xAxis: {
        type: 'category',
        data: d.map((x: any) => x.dayKey.slice(5)),
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisLabel: { color: '#64748B', fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#64748B', fontSize: 11 },
        splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
      },
      series: [
        {
          name: '每日全站 Token',
          type: 'bar',
          barMaxWidth: 26,
          itemStyle: { color: '#6D28D9', borderRadius: [4, 4, 0, 0] },
          data: d.map((x: any) => x.totalTokens),
        },
      ],
    });
  }
}

async function runAutoImport() {
  if (!importJsonText.value.trim()) return;
  importing.value = true;
  importResult.value = null;
  try {
    const parsed = JSON.parse(importJsonText.value);
    const list = Array.isArray(parsed) ? parsed : parsed.accounts || [];
    const res = await apiFetch('/api/global/import-legacy', {
      method: 'POST',
      body: JSON.stringify({ accounts: list }),
    });
    importResult.value = res;
    importJsonText.value = '';
    emit(
      'notify',
      `一键分舱导入完成：共导入 ${res.importedCount} 个账号，代理池新增 ${res.proxiesCreated} 个节点`
    );
    emit('refresh-sidebar');
    await loadOverview();
  } catch (err: any) {
    emit('notify', `导入失败：${err.message}`);
  } finally {
    importing.value = false;
  }
}

async function copyField(text: string, key: string, label: string) {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败');
  if (ok) {
    copiedId.value = key;
    setTimeout(() => {
      if (copiedId.value === key) copiedId.value = '';
    }, 1600);
  }
}

onMounted(() => {
  window.addEventListener('resize', handleResize);
  void loadOverview();
});
onUnmounted(() => {
  window.removeEventListener('resize', handleResize);
  disposeCharts();
});
</script>

<template>
  <div style="--pod-accent: #6d28d9; --pod-tint: #f5f3ff">
    <header class="page-header">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              style="background: #ede9fe; color: #6d28d9; border-color: #ddd6fe"
            >
              <Icon name="chart" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">全局总览与公共工具</h1>
                <span class="pill purple">8 舱总览</span>
                <span class="pill blue">旧版一键自动分舱导入</span>
              </div>
              <p class="page-desc">
                汇总查看全站 8 个反代专区的消耗走势、接入密钥清单，并支持一次粘贴旧版 accounts.json 自动按渠道分舱落库且代理去重。
              </p>
            </div>
          </div>
          <div class="header-actions">
            <button class="btn sm" style="height: 32px" :disabled="loading" @click="loadOverview">
              <Icon name="refresh" :size="14" />
              {{ loading ? '刷新中...' : '刷新总览' }}
            </button>
          </div>
        </div>

        <nav class="tabs-bar">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'reports' }"
            @click="switchTab('reports')"
          >
            <Icon name="chart" :size="14" />
            <span>全站数据总览</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'import' }"
            @click="switchTab('import')"
          >
            <Icon name="upload" :size="14" />
            <span>旧版一键分舱导入</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'endpoints' }"
            @click="switchTab('endpoints')"
          >
            <Icon name="key" :size="14" />
            <span>全舱入口与密钥</span>
          </button>
        </nav>
      </div>
    </header>

    <div class="workspace-body">
      <!-- Tab 1: Cross-pod reports -->
      <template v-if="activeTab === 'reports' && data">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">全站总请求 / 成功率</div>
            <div class="kpi-value">
              <span>{{ formatNumber(data.overview.totalRequests) }}</span>
              <span class="kpi-sub text-emerald">{{ Math.round(data.overview.successRate * 100) }}%</span>
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">全站累计 Tokens</div>
            <div class="kpi-value text-accent">{{ formatNumber(data.overview.totalTokens) }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">综合 Prompt 缓存命中率</div>
            <div class="kpi-value text-emerald">{{ Math.round(data.overview.cacheHitRate * 100) }}%</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">今日签到成功 / 活动总次</div>
            <div class="kpi-value text-amber">
              {{ data.overview.checkinSuccessToday }} / {{ data.overview.activityCountToday }}
            </div>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom: 16px">
          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div class="panel-title">24 小时全站消耗与缓存命中率</div>
            </div>
            <div class="panel-body">
              <div ref="trendEl" style="height: 250px; width: 100%"></div>
            </div>
          </section>
          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div class="panel-title">近 30 天全站每日 Token</div>
            </div>
            <div class="panel-body">
              <div ref="dailyEl" style="height: 250px; width: 100%"></div>
            </div>
          </section>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">8 大独立反代专区运行对比</div>
              <div class="panel-subtitle">点击任意专区名称可直达对应独立工作台</div>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>反代专区</th>
                  <th>账号 (启用/总数)</th>
                  <th>代理强绑</th>
                  <th>已启用模型</th>
                  <th>累计请求 / 成功率</th>
                  <th>消耗 Tokens</th>
                  <th>自动签到</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="ch in data.channels" :key="ch.channelId">
                  <td>
                    <button
                      type="button"
                      class="row"
                      style="background: none; border: none; cursor: pointer; padding: 0; gap: 8px"
                      @click="emit('open-channel', ch.channelId)"
                    >
                      <span
                        class="ch-badge"
                        style="width: 24px; height: 24px; font-size: 10px"
                        :style="{
                          background: getChannelBrand(ch.channelId).bg,
                          color: getChannelBrand(ch.channelId).color,
                          borderColor: getChannelBrand(ch.channelId).border,
                        }"
                      >
                        {{ getChannelBrand(ch.channelId).icon }}
                      </span>
                      <strong style="color: var(--ink)">{{ ch.name }}</strong>
                    </button>
                  </td>
                  <td class="tabular">{{ ch.enabledAccountCount }} / {{ ch.accountCount }}</td>
                  <td class="tabular text-emerald">{{ ch.boundProxyCount }}</td>
                  <td class="tabular">{{ ch.enabledModelCount }}</td>
                  <td class="tabular">
                    {{ ch.requests }}
                    <span class="text-muted">({{ Math.round(ch.successRate * 100) }}%)</span>
                  </td>
                  <td class="mono tabular">{{ formatNumber(ch.totalTokens) }}</td>
                  <td>
                    <span class="pill" :class="ch.autoCheckinEnabled ? 'green' : ''">
                      {{ ch.autoCheckinEnabled ? ch.checkinCron : '未开启' }}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>

      <!-- Tab 2: One-click legacy auto-dispatch import -->
      <section v-else-if="activeTab === 'import'" class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">旧版 Agent2API / Omni 账号一键自动分舱导入</div>
            <div class="panel-subtitle">
              粘贴一次完整 accounts.json，系统自动按渠道分派至 8 个独立专区，同时把代理自动去重并沉淀至「全局代理池」（损坏代理默认 Fail-Closed 拦截不落库）
            </div>
          </div>
        </div>
        <div class="panel-body">
          <div class="field">
            <label>accounts.json 内容（数组或包含 accounts 字段的对象）</label>
            <textarea
              v-model="importJsonText"
              rows="10"
              class="textarea mono"
              placeholder='[{"name":"wb-1","provider":"workbuddy","endpoint":"https://www.codebuddy.cn","accessToken":"...","proxy":"socks5h://user:pass@1.2.3.4:1080"}]'
            ></textarea>
          </div>
          <div class="row">
            <button class="btn primary" :disabled="importing || !importJsonText.trim()" @click="runAutoImport">
              <Icon name="upload" :size="14" />
              {{ importing ? '分舱解析导入中...' : '一键自动分舱导入' }}
            </button>
          </div>

          <div
            v-if="importResult"
            style="
              margin-top: 16px;
              padding: 14px 16px;
              background: var(--surface-subtle);
              border: 1px solid var(--border);
              border-radius: 10px;
            "
          >
            <div class="row" style="margin-bottom: 10px">
              <span class="pill green">导入账号 {{ importResult.importedCount }} 个</span>
              <span class="pill blue">代理池新增 {{ importResult.proxiesCreated }} 节点</span>
              <span v-if="importResult.skippedCount" class="pill amber">跳过 {{ importResult.skippedCount }} 条</span>
            </div>
            <div v-if="Object.keys(importResult.byChannel || {}).length" class="row" style="margin-bottom: 8px">
              <span
                v-for="(cnt, cid) in importResult.byChannel"
                :key="cid"
                class="pill"
                :style="{
                  background: getChannelBrand(String(cid)).bg,
                  color: getChannelBrand(String(cid)).color,
                  borderColor: getChannelBrand(String(cid)).border,
                }"
              >
                {{ cid }}: +{{ cnt }}
              </span>
            </div>
            <div v-if="importResult.errors?.length" class="code-block" style="margin-top: 8px">
              {{ importResult.errors.join('\n') }}
            </div>
          </div>
        </div>
      </section>

      <!-- Tab 3: All Endpoints & Keys Directory -->
      <section v-else-if="activeTab === 'endpoints' && data" class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">全站反代入口与 API Key 速查表</div>
            <div class="panel-subtitle">统一全局入口走智能路由，各独立专区入口严格仅调用对应专区账号池</div>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>入口名称</th>
                <th>Base URL (OpenAI / Anthropic 兼容)</th>
                <th>专区 API Key</th>
                <th style="width: 170px">快捷复制</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <div class="row" style="gap: 8px">
                    <span class="ch-badge" style="width: 24px; height: 24px; background: #dbeafe; color: #1d4ed8">
                      <Icon name="route" :size="12" />
                    </span>
                    <strong>全局智能路由</strong>
                  </div>
                </td>
                <td class="mono">{{ origin }}/v1</td>
                <td class="text-muted" style="font-size: 12px">由环境变量 GLOBAL_GATEWAY_KEY 控制</td>
                <td>
                  <button
                    class="btn sm"
                    @click="copyField(`${origin}/v1`, 'global-url', '全局 Base URL')"
                  >
                    <Icon :name="copiedId === 'global-url' ? 'check' : 'copy'" :size="12" />
                    复制 URL
                  </button>
                </td>
              </tr>
              <tr v-for="ch in data.channels" :key="ch.channelId">
                <td>
                  <div class="row" style="gap: 8px">
                    <span
                      class="ch-badge"
                      style="width: 24px; height: 24px; font-size: 10px"
                      :style="{
                        background: getChannelBrand(ch.channelId).bg,
                        color: getChannelBrand(ch.channelId).color,
                        borderColor: getChannelBrand(ch.channelId).border,
                      }"
                    >
                      {{ getChannelBrand(ch.channelId).icon }}
                    </span>
                    <strong>{{ ch.name }}</strong>
                  </div>
                </td>
                <td class="mono">{{ origin }}/{{ ch.channelId }}/v1</td>
                <td class="mono text-muted">{{ ch.apiKey.slice(0, 18) }}...</td>
                <td>
                  <div class="row" style="gap: 6px">
                    <button
                      class="btn sm"
                      @click="copyField(`${origin}/${ch.channelId}/v1`, `u-${ch.channelId}`, `${ch.name} Base URL`)"
                    >
                      <Icon :name="copiedId === `u-${ch.channelId}` ? 'check' : 'copy'" :size="12" />
                      URL
                    </button>
                    <button
                      class="btn sm"
                      @click="copyField(ch.apiKey, `k-${ch.channelId}`, `${ch.name} API Key`)"
                    >
                      <Icon :name="copiedId === `k-${ch.channelId}` ? 'check' : 'copy'" :size="12" />
                      Key
                    </button>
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
