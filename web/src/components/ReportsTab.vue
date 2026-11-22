<script setup lang="ts">
import { ref, onMounted, onUnmounted, nextTick } from 'vue';
import * as echarts from 'echarts';
import { apiFetch } from '../api/client';
import { formatNumber } from '../utils/clipboard';
import Icon from './Icon.vue';

const props = defineProps<{ channelId: string }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const report = ref<any>(null);
const loading = ref(false);
const loadErr = ref('');
const trendEl = ref<HTMLElement | null>(null);
const dailyEl = ref<HTMLElement | null>(null);
const heatEl = ref<HTMLElement | null>(null);

let trendChart: echarts.ECharts | null = null;
let dailyChart: echarts.ECharts | null = null;
let heatChart: echarts.ECharts | null = null;

function disposeCharts() {
  trendChart?.dispose();
  dailyChart?.dispose();
  heatChart?.dispose();
  trendChart = dailyChart = heatChart = null;
}

function handleResize() {
  trendChart?.resize();
  dailyChart?.resize();
  heatChart?.resize();
}

async function loadReport() {
  loading.value = true;
  loadErr.value = '';
  try {
    report.value = await apiFetch(`/api/channels/${props.channelId}/reports`);
    await nextTick();
    renderCharts();
  } catch (err: any) {
    loadErr.value = err.message || '加载报表失败';
    emit('notify', err.message);
  } finally {
    loading.value = false;
  }
}

function renderCharts() {
  if (!report.value) return;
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
    const h = report.value.hourly24h || [];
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
          name: 'Token 消耗',
          type: 'line',
          smooth: true,
          symbolSize: 5,
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(37, 99, 235, 0.18)' },
              { offset: 1, color: 'rgba(37, 99, 235, 0.01)' },
            ]),
          },
          itemStyle: { color: '#2563EB' },
          lineStyle: { width: 2.2 },
          data: h.map((x: any) => x.totalTokens),
        },
        {
          name: '缓存命中率',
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
    const d = report.value.daily30d || [];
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
          name: '每日总 Token',
          type: 'bar',
          barMaxWidth: 26,
          itemStyle: { color: '#6D28D9', borderRadius: [4, 4, 0, 0] },
          data: d.map((x: any) => x.totalTokens),
        },
      ],
    });
  }

  if (heatEl.value) {
    heatChart = echarts.init(heatEl.value);
    const now = new Date();
    const start = new Date(now.getTime() - 364 * 86400_000);
    // Align calendar range with Beijing time (UTC+8) used by backend dayKey
    const fmt = (dt: Date) => new Date(dt.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
    const heatData = (report.value.heatmap365d || []).map((x: any) => [x.dayKey, x.requests]);
    heatChart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        position: 'top',
        ...lightTooltip,
        formatter: (p: any) => `${p.data[0]}：<strong>${p.data[1]}</strong> 次请求`,
      },
      visualMap: {
        min: 0,
        max: Math.max(10, ...heatData.map((x: any) => x[1])),
        show: false,
        inRange: { color: ['#F1F5F9', '#DBEAFE', '#60A5FA', '#2563EB', '#059669'] },
      },
      calendar: {
        range: [fmt(start), fmt(now)],
        cellSize: ['auto', 16],
        left: 36,
        right: 16,
        top: 28,
        bottom: 12,
        splitLine: { show: true, lineStyle: { color: '#E2E8F0', width: 1 } },
        itemStyle: { borderWidth: 2.5, borderColor: '#FFFFFF', color: '#F1F5F9' },
        dayLabel: { color: '#64748B', fontSize: 11 },
        monthLabel: { color: '#64748B', fontSize: 11 },
        yearLabel: { show: false },
      },
      series: [{ type: 'heatmap', coordinateSystem: 'calendar', data: heatData }],
    });
  }
}

onMounted(() => {
  window.addEventListener('resize', handleResize);
  void loadReport();
});
onUnmounted(() => {
  window.removeEventListener('resize', handleResize);
  disposeCharts();
});
</script>

<template>
  <div v-if="!report" class="panel" style="padding: 36px; text-align: center">
    <div v-if="loading" class="text-muted">正在加载专区统计报表...</div>
    <div v-else>
      <div class="text-rose" style="margin-bottom: 10px">{{ loadErr || '暂无报表数据' }}</div>
      <button class="btn sm primary" @click="loadReport">重试加载</button>
    </div>
  </div>
  <div v-else>
    <div class="row" style="justify-content: space-between; margin-bottom: 14px">
      <div style="font-size: 13px; color: var(--muted)">仅统计当前独立专区的请求、Token 与签到记录</div>
      <button class="btn sm" :disabled="loading" @click="loadReport">
        <Icon name="refresh" :size="13" />
        {{ loading ? '刷新中...' : '刷新报表' }}
      </button>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">总请求数 / 成功率</div>
        <div class="kpi-value">
          <span>{{ formatNumber(report.overview.totalRequests) }}</span>
          <span class="kpi-sub text-emerald">{{ Math.round(report.overview.successRate * 100) }}%</span>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">累计消耗 Tokens</div>
        <div class="kpi-value text-accent" :title="String(report.overview.totalTokens)">
          {{ formatNumber(report.overview.totalTokens) }}
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Prompt 缓存命中率</div>
        <div class="kpi-value text-emerald">{{ Math.round(report.overview.cacheHitRate * 100) }}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">今日签到成功 / 活动总次</div>
        <div class="kpi-value text-amber">
          {{ report.overview.checkinSuccessToday }} / {{ report.overview.activityCountToday }}
        </div>
      </div>
    </div>

    <div class="grid-2" style="margin-bottom: 16px">
      <section class="panel" style="margin-bottom: 0">
        <div class="panel-header">
          <div class="panel-title">24 小时趋势（Token 消耗 + 缓存命中率）</div>
        </div>
        <div class="panel-body">
          <div ref="trendEl" style="height: 250px; width: 100%"></div>
        </div>
      </section>
      <section class="panel" style="margin-bottom: 0">
        <div class="panel-header">
          <div class="panel-title">近 30 天每日 Token 消耗</div>
        </div>
        <div class="panel-body">
          <div ref="dailyEl" style="height: 250px; width: 100%"></div>
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel-header">
        <div class="panel-title">365 天活跃度热力图（滚动近一年）</div>
      </div>
      <div class="panel-body">
        <div ref="heatEl" style="height: 185px; width: 100%"></div>
      </div>
    </section>

    <div class="grid-2">
      <section class="panel" style="margin-bottom: 0">
        <div class="panel-header">
          <div class="panel-title">单账号消耗排行</div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>账号</th>
                <th>请求数</th>
                <th>成功率</th>
                <th>总 Tokens</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!report.topAccounts.length">
                <td colspan="4" class="text-muted" style="text-align: center; padding: 24px">暂无调用数据</td>
              </tr>
              <tr v-for="a in report.topAccounts" :key="a.accountId">
                <td style="font-weight: 600">{{ a.accountName }}</td>
                <td class="tabular">{{ a.requests }}</td>
                <td class="tabular text-emerald" style="font-weight: 600">{{ Math.round(a.successRate * 100) }}%</td>
                <td class="mono tabular">{{ a.totalTokens.toLocaleString() }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel" style="margin-bottom: 0">
        <div class="panel-header">
          <div class="panel-title">单模型消耗排行</div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>模型</th>
                <th>请求数</th>
                <th>平均延迟</th>
                <th>总 Tokens</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!report.topModels.length">
                <td colspan="4" class="text-muted" style="text-align: center; padding: 24px">暂无调用数据</td>
              </tr>
              <tr v-for="m in report.topModels" :key="m.model">
                <td class="mono" style="font-weight: 600">{{ m.model }}</td>
                <td class="tabular">{{ m.requests }}</td>
                <td class="tabular">{{ m.avgLatencyMs }}ms</td>
                <td class="mono tabular">{{ m.totalTokens.toLocaleString() }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </div>
</template>
