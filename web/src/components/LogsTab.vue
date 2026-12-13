<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';

const props = defineProps<{ channelId: string }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const requestLogs = ref<any[]>([]);
const requestTotal = ref(0);
const activityLogs = ref<any[]>([]);
const activityTotal = ref(0);
const logMode = ref<'requests' | 'activities'>('requests');
const detailLog = ref<any>(null);
const activityDetailLog = ref<any>(null);

const filters = ref({
  statusGroup: '',
  onlyErrors: false,
  onlyFailover: false,
  isTest: '',
  success: '',
  q: '',
  limit: 100,
  offset: 0,
});

async function loadLogs(resetOffset = false) {
  if (resetOffset) filters.value.offset = 0;
  try {
    const params = new URLSearchParams();
    params.set('limit', String(filters.value.limit));
    params.set('offset', String(filters.value.offset));
    if (filters.value.statusGroup) params.set('statusGroup', filters.value.statusGroup);
    if (filters.value.onlyErrors) params.set('onlyErrors', '1');
    if (filters.value.onlyFailover) params.set('onlyFailover', '1');
    if (filters.value.isTest !== '') params.set('isTest', filters.value.isTest);
    if (filters.value.success !== '') params.set('success', filters.value.success);
    if (filters.value.q.trim()) params.set('q', filters.value.q.trim());

    const res = await apiFetch(`/api/channels/${props.channelId}/logs?${params.toString()}`);
    requestLogs.value = res.requestLogs || [];
    requestTotal.value = Number(res.requestTotal ?? requestLogs.value.length);
    activityLogs.value = res.activityLogs || [];
    activityTotal.value = Number(res.activityTotal ?? activityLogs.value.length);
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function changePage(delta: number) {
  const next = Math.max(0, filters.value.offset + delta * filters.value.limit);
  filters.value.offset = next;
  void loadLogs(false);
}

async function clearChannelLogs() {
  const label = logMode.value === 'requests' ? '请求流水' : '签到与活动台账';
  if (!confirm(`确定清空当前专区的${label}吗？`)) return;
  try {
    const res = await apiFetch(`/api/channels/${props.channelId}/logs?type=${logMode.value}`, {
      method: 'DELETE',
    });
    emit('notify', `已清理日志（请求 ${res.deletedRequests} 条，活动 ${res.deletedActivities} 条）`);
    await loadLogs(true);
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function exportCurrentLogs(fmt: 'json' | 'csv') {
  const rows = logMode.value === 'requests' ? requestLogs.value : activityLogs.value;
  if (!rows.length) {
    emit('notify', '当前列表无日志可导出');
    return;
  }
  let content = '';
  let mime = 'application/json;charset=utf-8';
  if (fmt === 'json') {
    content = JSON.stringify(rows, null, 2);
  } else {
    mime = 'text/csv;charset=utf-8';
    const keys = Object.keys(rows[0]);
    const csvLines = [
      keys.join(','),
      ...rows.map((r) =>
        keys
          .map((k) => {
            const val = r[k] == null ? '' : String(r[k]).replace(/"/g, '""');
            return `"${val}"`;
          })
          .join(',')
      ),
    ];
    content = csvLines.join('\n');
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${props.channelId}-${logMode.value}-${Date.now()}.${fmt}`;
  a.click();
  URL.revokeObjectURL(url);
}

function fmtTime(ms: number) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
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

function guardedTokPerSec(l: any): string | null {
  const out = Number(l.output_tokens || 0);
  const total = Number(l.latency_ms || 0);
  const ttft = l.ttft_ms != null ? Number(l.ttft_ms) : null;
  if (out <= 0 || ttft == null) return null;
  const win = total - ttft;
  if (win < 500 || win < total * 0.5) return null;
  return `${(out / (win / 1000)).toFixed(1)} tok/s`;
}

onMounted(() => loadLogs(true));
</script>

<template>
  <section class="panel">
    <div class="toolbar" style="flex-wrap: wrap; gap: 8px">
      <div class="segmented" role="tablist">
        <button
          type="button"
          class="seg-btn"
          :class="{ active: logMode === 'requests' }"
          @click="logMode = 'requests'"
        >
          <span>模型反代请求流水</span>
          <span class="seg-count">{{ requestTotal }}</span>
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: logMode === 'activities' }"
          @click="logMode = 'activities'"
        >
          <span>签到与活动领取台账</span>
          <span class="seg-count">{{ activityTotal }}</span>
        </button>
      </div>

      <div class="row" style="gap: 6px; flex-wrap: wrap">
        <template v-if="logMode === 'requests'">
          <select v-model="filters.statusGroup" class="select" style="width: 105px; padding: 4px 8px" @change="loadLogs(true)">
            <option value="">全部状态</option>
            <option value="2xx">2xx 成功</option>
            <option value="4xx">4xx 错误</option>
            <option value="5xx">5xx 错误</option>
          </select>
          <select v-model="filters.isTest" class="select" style="width: 110px; padding: 4px 8px" @change="loadLogs(true)">
            <option value="">全部来源</option>
            <option value="0">仅正式流量</option>
            <option value="1">仅实测流量</option>
          </select>
          <label class="row" style="font-size: 12px; cursor: pointer">
            <input v-model="filters.onlyErrors" type="checkbox" @change="loadLogs(true)" />
            <span>仅报错</span>
          </label>
          <label class="row" style="font-size: 12px; cursor: pointer">
            <input v-model="filters.onlyFailover" type="checkbox" @change="loadLogs(true)" />
            <span>仅发生切换</span>
          </label>
        </template>
        <template v-else>
          <select v-model="filters.success" class="select" style="width: 110px; padding: 4px 8px" @change="loadLogs(true)">
            <option value="">全部结果</option>
            <option value="1">仅成功</option>
            <option value="0">仅失败</option>
          </select>
        </template>
        <input
          v-model="filters.q"
          class="input"
          style="width: 165px; padding: 4px 8px"
          placeholder="搜模型/账号/错误..."
          @keyup.enter="loadLogs(true)"
        />
        <button class="btn sm" @click="loadLogs(true)">
          <Icon name="refresh" :size="13" />
          查询
        </button>
        <button class="btn sm" @click="exportCurrentLogs('json')">导出 JSON</button>
        <button class="btn sm" @click="exportCurrentLogs('csv')">导出 CSV</button>
        <button class="btn sm danger" @click="clearChannelLogs">清空</button>
      </div>
    </div>

    <div v-if="logMode === 'requests'" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>账号</th>
            <th>模型 / 来源</th>
            <th>状态 / TTFT / 延迟</th>
            <th>Tokens (入/出/缓)</th>
            <th>代理出口 / 密钥</th>
            <th style="width: 90px">详情</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!requestLogs.length">
            <td colspan="7">
              <div class="empty-state">
                <div class="empty-icon"><Icon name="log" :size="20" /></div>
                <div class="empty-title">暂无匹配的请求记录</div>
                <div class="empty-desc">通过全局 `/v1` 或「模型与实测」发起调用后，这里会记录 TTFT、故障切换轨迹与脱敏报文。</div>
              </div>
            </td>
          </tr>
          <tr v-for="l in requestLogs" :key="l.id">
            <td class="mono tabular text-muted">{{ fmtTime(l.created_at) }}</td>
            <td style="font-weight: 600">{{ l.account_name || l.account_id }}</td>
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
              <span v-if="l.ttft_ms != null" class="text-muted" style="margin-left: 6px; font-size: 12px">
                首字 {{ l.ttft_ms }}ms ·
              </span>
              <span class="text-muted" style="font-size: 12px">{{ l.latency_ms }}ms</span>
              <span v-if="guardedTokPerSec(l)" class="pill blue" style="margin-left: 5px">
                {{ guardedTokPerSec(l) }}
              </span>
            </td>
            <td class="mono tabular">{{ l.input_tokens }} / {{ l.output_tokens }} / {{ l.cached_tokens }}</td>
            <td>
              <div class="mono" style="font-size: 12px">{{ l.proxy_label || 'direct' }}</div>
              <div v-if="l.api_key_name" style="font-size: 11px" class="text-muted">{{ l.api_key_name }}</div>
            </td>
            <td>
              <button class="btn sm" @click="detailLog = l">详情</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-else class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>账号</th>
            <th>动作</th>
            <th>结果 / 奖励</th>
            <th>所走代理</th>
            <th>消息详情</th>
            <th style="width: 85px">报文</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!activityLogs.length">
            <td colspan="7">
              <div class="empty-state">
                <div class="empty-icon"><Icon name="gift" :size="20" /></div>
                <div class="empty-title">暂无匹配的签到与活动流水</div>
                <div class="empty-desc">执行本专区签到或定时任务后，这里会记录奖励明细及实际使用的代理通道。</div>
              </div>
            </td>
          </tr>
          <tr v-for="l in activityLogs" :key="l.id">
            <td class="mono tabular text-muted">{{ fmtTime(l.created_at) }}</td>
            <td style="font-weight: 600">{{ l.account_name || l.account_id }}</td>
            <td>{{ l.activity_name }}</td>
            <td>
              <span class="pill" :class="l.success ? 'green' : 'red'">{{ l.success ? '成功' : '失败' }}</span>
              <span v-if="l.reward_summary" class="pill amber" style="margin-left: 6px">{{ l.reward_summary }}</span>
            </td>
            <td>
              <span class="pill" :class="l.proxy_label || l.proxy_url ? 'green' : ''">
                {{ l.proxy_label ? `${l.proxy_label} (${l.proxy_protocol || 'proxy'})` : l.proxy_url ? '已走绑定代理' : 'direct' }}
              </span>
            </td>
            <td style="font-size: 12px" class="text-muted">{{ l.message }}</td>
            <td>
              <button v-if="l.raw_detail_json" class="btn sm" @click="activityDetailLog = l">原始报文</button>
              <span v-else class="text-muted" style="font-size: 11px">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="toolbar" style="border-top: 1px solid var(--border); border-bottom: none">
      <div class="text-muted" style="font-size: 12px">
        共 {{ logMode === 'requests' ? requestTotal : activityTotal }} 条记录，当前偏移 {{ filters.offset }}
      </div>
      <div class="row" style="gap: 6px">
        <button class="btn sm" :disabled="filters.offset === 0" @click="changePage(-1)">上一页</button>
        <button
          class="btn sm"
          :disabled="filters.offset + filters.limit >= (logMode === 'requests' ? requestTotal : activityTotal)"
          @click="changePage(1)"
        >
          下一页
        </button>
      </div>
    </div>

    <!-- Request Detail & Failover Trace & Redacted Debug Capture Modal -->
    <div v-if="detailLog" class="modal-mask" @click.self="detailLog = null">
      <div class="modal-box" style="max-width: 680px">
        <div class="modal-header">
          <div class="modal-title">请求追踪与故障切换回放</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="detailLog = null">
            <Icon name="close" :size="16" />
          </button>
        </div>

        <div class="grid-2" style="margin-bottom: 14px">
          <div class="sub-card">
            <div style="font-size: 11px; color: var(--muted)">模型 / 上游映射</div>
            <div class="mono" style="font-weight: 700">{{ detailLog.model }} → {{ detailLog.upstream_model || detailLog.model }}</div>
            <div style="font-size: 11px; color: var(--muted)">
              账号：{{ detailLog.account_name || detailLog.account_id }} · 时间：{{ fmtTime(detailLog.created_at) }}
            </div>
          </div>
          <div class="sub-card">
            <div style="font-size: 11px; color: var(--muted)">代理出口 / API Key</div>
            <div class="mono" style="font-weight: 600">{{ detailLog.proxy_label || 'direct' }}</div>
            <div style="font-size: 11px; color: var(--muted)">密钥：{{ detailLog.api_key_name || '公开 / 默认' }}</div>
          </div>
        </div>

        <div class="row tabular" style="margin-bottom: 14px">
          <span class="pill" :class="detailLog.status_code >= 200 && detailLog.status_code < 300 ? 'green' : 'red'">
            HTTP {{ detailLog.status_code }}
          </span>
          <span v-if="detailLog.ttft_ms != null" class="pill">TTFT {{ detailLog.ttft_ms }}ms</span>
          <span class="pill">总耗时 {{ detailLog.latency_ms }}ms</span>
          <span v-if="guardedTokPerSec(detailLog)" class="pill blue">{{ guardedTokPerSec(detailLog) }}</span>
          <span class="pill">Tokens {{ detailLog.input_tokens }} / {{ detailLog.output_tokens }} / 缓 {{ detailLog.cached_tokens }}</span>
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
                <div class="mono text-muted" style="font-size: 11px; margin-top: 4px">
                  出口：{{ step.proxyLabel }}
                </div>
                <div v-if="step.error" class="text-rose" style="font-size: 11px; margin-top: 3px">
                  {{ step.error }}
                </div>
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

    <!-- Activity Raw Detail Modal -->
    <div v-if="activityDetailLog" class="modal-mask" @click.self="activityDetailLog = null">
      <div class="modal-box" style="max-width: 600px">
        <div class="modal-header">
          <div class="modal-title">{{ activityDetailLog.activity_name }} · 上游原始响应</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="activityDetailLog = null">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="code-block" style="max-height: 360px; overflow: auto">{{ activityDetailLog.raw_detail_json }}</div>
      </div>
    </div>
  </section>
</template>
