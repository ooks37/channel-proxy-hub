<script setup lang="ts">
import { ref, onMounted, onUnmounted, nextTick } from 'vue';
import * as echarts from 'echarts';
import { apiFetch } from '../api/client';
import { getChannelBrand, formatNumber } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'open-channel', channelId: string): void;
}>();

const data = ref<any>(null);
const loading = ref(false);
const logFilterChannel = ref('');

const trendEl = ref<HTMLElement | null>(null);
const dailyEl = ref<HTMLElement | null>(null);
let trendChart: echarts.ECharts | null = null;
let dailyChart: echarts.ECharts | null = null;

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
    const q = logFilterChannel.value ? `?channelId=${encodeURIComponent(logFilterChannel.value)}` : '';
    data.value = await apiFetch(`/api/global/overview${q}`);
    await nextTick();
    renderCharts();
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loading.value = false;
  }
}

function fmtTime(ms: number) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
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
    <header class="page-header" style="padding-bottom: 16px">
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
                <h1 class="page-title">数据总览</h1>
                <span class="pill purple">全站 8 舱汇总</span>
                <span class="pill blue">实时调用监控</span>
              </div>
              <p class="page-desc">
                汇总展示全部 8 个反代专区的 Token 消耗趋势、Prompt 缓存命中率、各专区对比及最近请求流水。
              </p>
            </div>
          </div>
          <div class="header-actions">
            <button class="btn sm" style="height: 32px" :disabled="loading" @click="loadOverview">
              <Icon name="refresh" :size="14" />
              {{ loading ? '刷新中...' : '刷新报表' }}
            </button>
          </div>
        </div>
      </div>
    </header>

    <div v-if="data" class="workspace-body">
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
            <div class="panel-title">8 大反代专区运行对比</div>
            <div class="panel-subtitle">点击任意专区直接进入对应独立工作台</div>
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

      <section class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">按 API Key 消耗归因</div>
            <div class="panel-subtitle">统计各把全局密钥的请求量、成功率、Prompt 缓存命中率与累计 Tokens</div>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>API Key 名称</th>
                <th>请求数</th>
                <th>成功率</th>
                <th>缓存命中率</th>
                <th>累计 Tokens</th>
                <th>最近调用</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!data.byApiKey?.length">
                <td colspan="6" class="text-muted" style="text-align: center; padding: 22px">暂无 API Key 调用统计</td>
              </tr>
              <tr v-for="k in data.byApiKey" :key="k.keyName">
                <td style="font-weight: 600">{{ k.keyName }}</td>
                <td class="tabular">{{ k.requests }}</td>
                <td class="tabular text-emerald" style="font-weight: 600">{{ Math.round(k.successRate * 100) }}%</td>
                <td class="tabular">{{ Math.round(k.cacheHitRate * 100) }}%</td>
                <td class="mono tabular">{{ formatNumber(k.totalTokens) }}</td>
                <td class="mono text-muted" style="font-size: 11px">{{ k.lastUsedAt ? fmtTime(k.lastUsedAt) : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">全站最近反代请求流水</div>
            <div class="panel-subtitle">按专区筛选或统一追踪代理出口与延迟</div>
          </div>
          <select
            v-model="logFilterChannel"
            class="select"
            style="width: 190px; padding: 5px 8px"
            @change="loadOverview"
          >
            <option value="">全部 8 个专区</option>
            <option v-for="ch in data.channels" :key="ch.channelId" :value="ch.channelId">
              {{ ch.name }}
            </option>
          </select>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>专区</th>
                <th>模型 / 来源</th>
                <th>状态 / 延迟</th>
                <th>Tokens (入/出/缓存)</th>
                <th>代理出口</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!data.recentLogs?.length">
                <td colspan="6" class="text-muted" style="text-align: center; padding: 26px">
                  暂无全站反代请求记录
                </td>
              </tr>
              <tr v-for="l in data.recentLogs" :key="l.id">
                <td class="mono tabular text-muted">{{ fmtTime(l.created_at) }}</td>
                <td>
                  <span
                    class="pill"
                    :style="{
                      background: getChannelBrand(l.channel_id).bg,
                      color: getChannelBrand(l.channel_id).color,
                      borderColor: getChannelBrand(l.channel_id).border,
                    }"
                  >
                    {{ l.channel_id }}
                  </span>
                </td>
                <td>
                  <span class="mono" style="font-weight: 600">{{ l.model }}</span>
                  <span class="pill blue" style="margin-left: 6px">{{ l.route_source }}</span>
                </td>
                <td class="tabular">
                  <span class="pill" :class="l.status_code >= 200 && l.status_code < 300 ? 'green' : 'red'">
                    {{ l.status_code }}
                  </span>
                  <span class="text-muted" style="margin-left: 6px">{{ l.latency_ms }}ms</span>
                </td>
                <td class="mono tabular">{{ l.input_tokens }} / {{ l.output_tokens }} / {{ l.cached_tokens }}</td>
                <td class="mono">{{ l.proxy_label || 'direct' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </div>
</template>
