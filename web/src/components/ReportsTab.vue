<script setup lang="ts">
import { ref, onMounted, onUnmounted, nextTick } from 'vue';
import * as echarts from 'echarts';
import { apiFetch } from '../api/client';
import { formatNumber } from '../utils/clipboard';

const props = defineProps<{ channelId: string }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const report = ref<any>(null);
const loading = ref(false);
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
  try {
    report.value = await apiFetch(`/api/channels/${props.channelId}/reports`);
    await nextTick();
    renderCharts();
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loading.value = false;
  }
}

function renderCharts() {
  if (!report.value) return;
  disposeCharts();

  if (trendEl.value) {
    trendChart = echarts.init(trendEl.value);
    const h = report.value.hourly24h || [];
    trendChart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#8a9bb8' }, top: 0 },
      grid: { left: 56, right: 56, top: 38, bottom: 28 },
      xAxis: {
        type: 'category',
        data: h.map((x: any) => x.hourKey.slice(11)),
        axisLabel: { color: '#8a9bb8' },
      },
      yAxis: [
        { type: 'value', name: 'Tokens', axisLabel: { color: '#8a9bb8' }, splitLine: { lineStyle: { color: '#22304a' } } },
        { type: 'value', name: '缓存命中%', max: 100, axisLabel: { color: '#8a9bb8', formatter: '{value}%' }, splitLine: { show: false } },
      ],
      series: [
        {
          name: 'Token 消耗',
          type: 'line',
          smooth: true,
          areaStyle: { color: 'rgba(59,130,246,0.22)' },
          itemStyle: { color: '#3b82f6' },
          data: h.map((x: any) => x.totalTokens),
        },
        {
          name: '缓存命中率',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          itemStyle: { color: '#10b981' },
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
      tooltip: { trigger: 'axis' },
      grid: { left: 56, right: 20, top: 20, bottom: 28 },
      xAxis: {
        type: 'category',
        data: d.map((x: any) => x.dayKey.slice(5)),
        axisLabel: { color: '#8a9bb8' },
      },
      yAxis: { type: 'value', axisLabel: { color: '#8a9bb8' }, splitLine: { lineStyle: { color: '#22304a' } } },
      series: [
        {
          name: '每日总 Token',
          type: 'bar',
          itemStyle: { color: '#8b5cf6', borderRadius: [5, 5, 0, 0] },
          data: d.map((x: any) => x.totalTokens),
        },
      ],
    });
  }

  if (heatEl.value) {
    heatChart = echarts.init(heatEl.value);
    const now = new Date();
    const start = new Date(now.getTime() - 364 * 86400_000);
    const fmt = (dt: Date) => dt.toISOString().slice(0, 10);
    const heatData = (report.value.heatmap365d || []).map((x: any) => [x.dayKey, x.requests]);
    heatChart.setOption({
      backgroundColor: 'transparent',
      tooltip: { position: 'top', formatter: (p: any) => `${p.data[0]}：${p.data[1]} 次请求` },
      visualMap: {
        min: 0,
        max: Math.max(10, ...heatData.map((x: any) => x[1])),
        show: false,
        inRange: { color: ['#162033', '#1d4ed8', '#3b82f6', '#10b981'] },
      },
      calendar: {
        range: [fmt(start), fmt(now)],
        cellSize: ['auto', 14],
        left: 36,
        right: 16,
        top: 26,
        itemStyle: { borderWidth: 2, borderColor: '#0f1625', color: '#162033' },
        dayLabel: { color: '#8a9bb8' },
        monthLabel: { color: '#8a9bb8' },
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
  <div v-if="report">
    <div class="row" style="justify-content: flex-end; margin-bottom: 10px">
      <button class="btn sm" :disabled="loading" @click="loadReport">
        {{ loading ? '刷新中...' : '🔄 刷新本专区报表' }}
      </button>
    </div>

    <div class="grid-4" style="margin-bottom: 16px">
      <div class="stat-card">
        <div class="label">本专区总请求 / 成功率</div>
        <div class="value">
          {{ formatNumber(report.overview.totalRequests) }}
          <span style="font-size: 13px; color: #34d399">({{ Math.round(report.overview.successRate * 100) }}%)</span>
        </div>
      </div>
      <div class="stat-card">
        <div class="label">本专区总消耗 Tokens</div>
        <div class="value" style="color: #60a5fa" :title="String(report.overview.totalTokens)">
          {{ formatNumber(report.overview.totalTokens) }}
        </div>
      </div>
      <div class="stat-card">
        <div class="label">Prompt 缓存命中率</div>
        <div class="value" style="color: #34d399">{{ Math.round(report.overview.cacheHitRate * 100) }}%</div>
      </div>
      <div class="stat-card">
        <div class="label">今日签到成功 / 活动总次</div>
        <div class="value" style="color: #fbbf24">
          {{ report.overview.checkinSuccessToday }} / {{ report.overview.activityCountToday }}
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title" style="margin-bottom: 8px">24 小时趋势（Token 消耗 + 缓存命中率双轴）</div>
        <div ref="trendEl" style="height: 260px; width: 100%"></div>
      </div>
      <div class="card">
        <div class="card-title" style="margin-bottom: 8px">近 30 天每日 Token 消耗柱状图</div>
        <div ref="dailyEl" style="height: 260px; width: 100%"></div>
      </div>
    </div>

    <div class="card">
      <div class="card-title" style="margin-bottom: 8px">365 天活跃度热力图（滚动近一年）</div>
      <div ref="heatEl" style="height: 160px; width: 100%"></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title" style="margin-bottom: 10px">本专区单账号消耗排行</div>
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
              <td colspan="4" style="text-align: center; color: var(--muted)">暂无调用数据</td>
            </tr>
            <tr v-for="a in report.topAccounts" :key="a.accountId">
              <td>{{ a.accountName }}</td>
              <td>{{ a.requests }}</td>
              <td style="color: #34d399">{{ Math.round(a.successRate * 100) }}%</td>
              <td class="mono">{{ a.totalTokens.toLocaleString() }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="card">
        <div class="card-title" style="margin-bottom: 10px">本专区单模型消耗排行</div>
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
              <td colspan="4" style="text-align: center; color: var(--muted)">暂无调用数据</td>
            </tr>
            <tr v-for="m in report.topModels" :key="m.model">
              <td class="mono">{{ m.model }}</td>
              <td>{{ m.requests }}</td>
              <td>{{ m.avgLatencyMs }}ms</td>
              <td class="mono">{{ m.totalTokens.toLocaleString() }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
