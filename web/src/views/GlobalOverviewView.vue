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
const loadErr = ref('');
const logFilterChannel = ref('');
const logStatusGroup = ref('');
const logOnlyErrors = ref(false);
const logOnlyFailover = ref(false);
const logKeyword = ref('');
const detailLog = ref<any>(null);
const inFlightRequests = ref<any[]>([]);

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
  loadErr.value = '';
  try {
    const params = new URLSearchParams();
    if (logFilterChannel.value) params.set('channelId', logFilterChannel.value);
    if (logStatusGroup.value) params.set('statusGroup', logStatusGroup.value);
    if (logOnlyErrors.value) params.set('onlyErrors', '1');
    if (logOnlyFailover.value) params.set('onlyFailover', '1');
    if (logKeyword.value.trim()) params.set('q', logKeyword.value.trim());
    const qs = params.toString() ? `?${params.toString()}` : '';
    data.value = await apiFetch(`/api/global/overview${qs}`);
    inFlightRequests.value = data.value.inFlightRequests || [];
    await nextTick();
    renderCharts();
  } catch (err: any) {
    loadErr.value = err.message || '加载总览数据失败';
    emit('notify', err.message);
  } finally {
    loading.value = false;
  }
}

async function abortInFlight(id: string) {
  try {
    await apiFetch(`/api/global/in-flight/${encodeURIComponent(id)}/abort`, {
      method: 'POST',
      body: '{}',
    });
    emit('notify', `已强制中止在途请求 ${id}`);
    await loadOverview();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function parseTrace(raw: string | null | undefined): any[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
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

    <div v-if="!data" class="workspace-body">
      <section class="panel" style="padding: 36px; text-align: center">
        <div v-if="loading" class="text-muted">正在加载全站总览报表...</div>
        <div v-else>
          <div class="text-rose" style="margin-bottom: 10px">{{ loadErr || '暂无全站统计数据' }}</div>
          <button class="btn sm primary" @click="loadOverview">重试加载</button>
        </div>
      </section>
    </div>

    <div v-else class="workspace-body">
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

      <!-- Real-Time In-Flight Request Monitor & Force-Abort -->
      <section class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">实时在途请求监控 (In-Flight Requests)</div>
            <div class="panel-subtitle">
              实时追踪当前正在生成的上游请求、绑定代理与耗时，支持一键强制中止卡死连接并立即释放账号并发槽位
            </div>
          </div>
          <span class="pill" :class="inFlightRequests.length ? 'blue' : 'green'">
            当前在途 {{ inFlightRequests.length }} 个
          </span>
        </div>
        <div v-if="inFlightRequests.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>请求 ID</th>
                <th>专区 / 账号</th>
                <th>模型 → 上游</th>
                <th>代理出口</th>
                <th>已耗时</th>
                <th style="width: 110px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="req in inFlightRequests" :key="req.id">
                <td class="mono text-muted" style="font-size: 11px">{{ req.id }}</td>
                <td>
                  <span class="pill">{{ req.channelId }}</span>
                  <strong style="margin-left: 6px">{{ req.accountName }}</strong>
                </td>
                <td class="mono">{{ req.model }} → {{ req.upstreamModel }}</td>
                <td class="mono">{{ req.proxyLabel }}</td>
                <td class="tabular">{{ req.elapsedMs }}ms</td>
                <td>
                  <button class="btn sm danger" @click="abortInFlight(req.id)">强杀中止</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header" style="flex-wrap: wrap; gap: 8px">
          <div>
            <div class="panel-title">全站最近反代请求流水 ({{ data.recentLogsTotal ?? data.recentLogs?.length ?? 0 }})</div>
            <div class="panel-subtitle">支持 SQL 级多维检索，点击「详情」查看故障切换轨迹与脱敏抓包快照</div>
          </div>
          <div class="row" style="gap: 6px; flex-wrap: wrap">
            <select
              v-model="logFilterChannel"
              class="select"
              style="width: 155px; padding: 4px 8px"
              @change="loadOverview"
            >
              <option value="">全部 8 个专区</option>
              <option v-for="ch in data.channels" :key="ch.channelId" :value="ch.channelId">
                {{ ch.name }}
              </option>
            </select>
            <select
              v-model="logStatusGroup"
              class="select"
              style="width: 105px; padding: 4px 8px"
              @change="loadOverview"
            >
              <option value="">全部状态</option>
              <option value="2xx">2xx 成功</option>
              <option value="4xx">4xx 错误</option>
              <option value="5xx">5xx 错误</option>
            </select>
            <label class="row" style="font-size: 12px; cursor: pointer">
              <input v-model="logOnlyErrors" type="checkbox" @change="loadOverview" />
              <span>仅报错</span>
            </label>
            <label class="row" style="font-size: 12px; cursor: pointer">
              <input v-model="logOnlyFailover" type="checkbox" @change="loadOverview" />
              <span>仅切换</span>
            </label>
            <input
              v-model="logKeyword"
              class="input"
              style="width: 155px; padding: 4px 8px"
              placeholder="搜模型/账号/错误..."
              @keyup.enter="loadOverview"
            />
            <button class="btn sm" @click="loadOverview">查询</button>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>专区 / 账号</th>
                <th>模型 / 来源</th>
                <th>状态 / 延迟</th>
                <th>Tokens (入/出/缓存)</th>
                <th>代理出口</th>
                <th style="width: 80px">详情</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!data.recentLogs?.length">
                <td colspan="7" class="text-muted" style="text-align: center; padding: 26px">
                  暂无匹配的全站反代请求记录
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
                  <span style="margin-left: 6px; font-weight: 600">{{ l.account_name || l.account_id }}</span>
                </td>
                <td>
                  <span class="mono" style="font-weight: 600">{{ l.model }}</span>
                  <span v-if="l.is_test" class="pill purple" style="margin-left: 6px">实测</span>
                  <span v-else class="pill blue" style="margin-left: 6px">{{ l.route_source }}</span>
                  <span v-if="parseTrace(l.trace_json).length > 1" class="pill amber" style="margin-left: 4px">
                    切换 {{ parseTrace(l.trace_json).length - 1 }} 次
                  </span>
                </td>
                <td class="tabular">
                  <span class="pill" :class="l.status_code >= 200 && l.status_code < 300 ? 'green' : 'red'">
                    {{ l.status_code }}
                  </span>
                  <span class="text-muted" style="margin-left: 6px">{{ l.latency_ms }}ms</span>
                </td>
                <td class="mono tabular">{{ l.input_tokens }} / {{ l.output_tokens }} / {{ l.cached_tokens }}</td>
                <td class="mono">{{ l.proxy_label || 'direct' }}</td>
                <td>
                  <button class="btn sm" @click="detailLog = l">详情</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- Global Request Detail & Failover Trace Modal -->
    <div v-if="detailLog" class="modal-mask" @click.self="detailLog = null">
      <div class="modal-box" style="max-width: 680px">
        <div class="modal-header">
          <div class="modal-title">全站请求追踪与故障切换回放</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="detailLog = null">
            <Icon name="close" :size="16" />
          </button>
        </div>

        <div class="grid-2" style="margin-bottom: 14px">
          <div class="sub-card">
            <div style="font-size: 11px; color: var(--muted)">专区 / 账号 / 模型</div>
            <div class="mono" style="font-weight: 700">
              [{{ detailLog.channel_id }}] {{ detailLog.account_name || detailLog.account_id }}
            </div>
            <div class="mono" style="font-size: 12px">{{ detailLog.model }} → {{ detailLog.upstream_model || detailLog.model }}</div>
          </div>
          <div class="sub-card">
            <div style="font-size: 11px; color: var(--muted)">代理出口 / API Key</div>
            <div class="mono" style="font-weight: 600">{{ detailLog.proxy_label || 'direct' }}</div>
            <div style="font-size: 11px; color: var(--muted)">
              密钥：{{ detailLog.api_key_name || '公开 / 默认' }} · {{ fmtTime(detailLog.created_at) }}
            </div>
          </div>
        </div>

        <div v-if="detailLog.disguise_report" class="field">
          <label>1:1 客户端伪装报告</label>
          <div class="code-block">{{ detailLog.disguise_report }}</div>
        </div>

        <div v-if="detailLog.error_msg" class="field">
          <label>错误详情</label>
          <div class="code-block" style="color: var(--rose)">{{ detailLog.error_msg }}</div>
        </div>

        <div v-if="detailLog.debug_req_json" class="field">
          <label>脱敏上游请求快照 (Debug Capture Request)</label>
          <div class="code-block" style="max-height: 180px; overflow: auto">{{ detailLog.debug_req_json }}</div>
        </div>

        <div v-if="detailLog.debug_res_json" class="field">
          <label>脱敏上游响应快照 (Debug Capture Response)</label>
          <div class="code-block" style="max-height: 180px; overflow: auto">{{ detailLog.debug_res_json }}</div>
        </div>

        <div v-if="parseTrace(detailLog.trace_json).length" class="field">
          <label>路由尝试与故障切换轨迹 ({{ parseTrace(detailLog.trace_json).length }} 步)</label>
          <div class="trace-list">
            <div v-for="(step, i) in parseTrace(detailLog.trace_json)" :key="i" class="trace-step">
              <div>
                <div class="row" style="gap: 6px">
                  <span class="pill blue">#{{ step.attempt }}</span>
                  <strong>{{ step.channelId }}</strong>
                  <span class="mono">{{ step.accountName }}</span>
                  <span v-if="step.stickyHit" class="pill green">粘性命中</span>
                </div>
                <div class="mono text-muted" style="font-size: 11px; margin-top: 4px">出口：{{ step.proxyLabel }}</div>
                <div v-if="step.error" class="text-rose" style="font-size: 11px; margin-top: 3px">{{ step.error }}</div>
              </div>
              <div class="row tabular" style="flex-shrink: 0">
                <span class="pill" :class="step.statusCode >= 200 && step.statusCode < 300 ? 'green' : 'red'">
                  {{ step.statusCode }}
                </span>
                <span class="text-muted">{{ step.latencyMs }}ms</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
