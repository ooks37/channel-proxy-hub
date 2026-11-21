<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channelId: string }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const requestLogs = ref<any[]>([]);
const activityLogs = ref<any[]>([]);
const logMode = ref<'requests' | 'activities'>('requests');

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

onMounted(loadLogs);
</script>

<template>
  <div class="card">
    <div class="card-header">
      <div class="row">
        <button class="btn sm" :class="{ primary: logMode === 'requests' }" @click="logMode = 'requests'">
          模型反代请求流水 ({{ requestLogs.length }})
        </button>
        <button class="btn sm" :class="{ primary: logMode === 'activities' }" @click="logMode = 'activities'">
          签到与活动领取台账 ({{ activityLogs.length }})
        </button>
      </div>
      <button class="btn sm" @click="loadLogs">刷新日志</button>
    </div>

    <div v-if="logMode === 'requests'" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>来源 / 模型</th>
            <th>状态 / 延迟</th>
            <th>Tokens (入/出/缓存)</th>
            <th>代理出口</th>
            <th>1:1 伪装与错误详情</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!requestLogs.length">
            <td colspan="6" style="text-align: center; color: var(--muted); padding: 20px">暂无请求记录</td>
          </tr>
          <tr v-for="l in requestLogs" :key="l.id">
            <td class="mono">{{ fmtTime(l.created_at) }}</td>
            <td>
              <span class="pill blue" style="margin-right: 4px">{{ l.route_source }}</span>
              <span class="mono">{{ l.model }}</span>
            </td>
            <td>
              <span class="pill" :class="l.status_code >= 200 && l.status_code < 300 ? 'green' : 'red'">
                {{ l.status_code }}
              </span>
              <span style="margin-left: 6px; color: var(--muted)">{{ l.latency_ms }}ms</span>
            </td>
            <td class="mono">{{ l.input_tokens }} / {{ l.output_tokens }} / {{ l.cached_tokens }}</td>
            <td class="mono">{{ l.proxy_label || 'direct' }}</td>
            <td style="font-size: 12px; color: var(--muted)">
              {{ l.error_msg || l.disguise_report || '—' }}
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
            <td colspan="6" style="text-align: center; color: var(--muted); padding: 20px">暂无签到与活动流水</td>
          </tr>
          <tr v-for="l in activityLogs" :key="l.id">
            <td class="mono">{{ fmtTime(l.created_at) }}</td>
            <td>{{ l.account_name || l.account_id }}</td>
            <td>{{ l.activity_name }}</td>
            <td>
              <span class="pill" :class="l.success ? 'green' : 'red'">{{ l.success ? '成功' : '失败' }}</span>
              <span v-if="l.reward_summary" class="pill amber" style="margin-left: 4px">{{ l.reward_summary }}</span>
            </td>
            <td class="mono">{{ l.proxy_url ? '🛡️ 已走绑定代理' : 'direct' }}</td>
            <td style="font-size: 12px">{{ l.message }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
