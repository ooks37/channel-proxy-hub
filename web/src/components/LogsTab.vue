<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';

const props = defineProps<{ channelId: string }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const requestLogs = ref<any[]>([]);
const activityLogs = ref<any[]>([]);
const logMode = ref<'requests' | 'activities'>('requests');
const detailLog = ref<any>(null);

async function loadLogs() {
  try {
    const res = await apiFetch(`/api/channels/${props.channelId}/logs?limit=100`);
    requestLogs.value = res.requestLogs || [];
    activityLogs.value = res.activityLogs || [];
  } catch (err: any) {
    emit('notify', err.message);
  }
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

onMounted(loadLogs);
</script>

<template>
  <section class="panel">
    <div class="toolbar">
      <div class="segmented" role="tablist">
        <button
          type="button"
          class="seg-btn"
          :class="{ active: logMode === 'requests' }"
          @click="logMode = 'requests'"
        >
          <span>模型反代请求流水</span>
          <span class="seg-count">{{ requestLogs.length }}</span>
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: logMode === 'activities' }"
          @click="logMode = 'activities'"
        >
          <span>签到与活动领取台账</span>
          <span class="seg-count">{{ activityLogs.length }}</span>
        </button>
      </div>
      <button class="btn sm" @click="loadLogs">
        <Icon name="refresh" :size="13" />
        刷新日志
      </button>
    </div>

    <div v-if="logMode === 'requests'" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>模型 / 来源</th>
            <th>状态 / TTFT / 延迟</th>
            <th>Tokens (入/出/缓)</th>
            <th>代理出口 / 密钥</th>
            <th style="width: 90px">详情</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!requestLogs.length">
            <td colspan="6">
              <div class="empty-state">
                <div class="empty-icon"><Icon name="log" :size="20" /></div>
                <div class="empty-title">暂无反代请求记录</div>
                <div class="empty-desc">通过全局 `/v1` 或「模型与实测」发起调用后，这里会记录 TTFT、故障切换轨迹与伪装详情。</div>
              </div>
            </td>
          </tr>
          <tr v-for="l in requestLogs" :key="l.id">
            <td class="mono tabular text-muted">{{ fmtTime(l.created_at) }}</td>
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
          </tr>
        </thead>
        <tbody>
          <tr v-if="!activityLogs.length">
            <td colspan="6">
              <div class="empty-state">
                <div class="empty-icon"><Icon name="gift" :size="20" /></div>
                <div class="empty-title">暂无签到与活动流水</div>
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
              <span class="pill" :class="l.proxy_url ? 'green' : ''">{{ l.proxy_url ? '已走绑定代理' : 'direct' }}</span>
            </td>
            <td style="font-size: 12px" class="text-muted">{{ l.message }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Request Detail & Failover Trace Modal -->
    <div v-if="detailLog" class="modal-mask" @click.self="detailLog = null">
      <div class="modal-box" style="max-width: 640px">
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
            <div style="font-size: 11px; color: var(--muted)">时间：{{ fmtTime(detailLog.created_at) }}</div>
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
  </section>
</template>
