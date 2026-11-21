<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';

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
            <th>来源 / 模型</th>
            <th>状态 / 延迟</th>
            <th>Tokens (入 / 出 / 缓存)</th>
            <th>代理出口</th>
            <th>1:1 伪装与错误详情</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!requestLogs.length">
            <td colspan="6">
              <div class="empty-state">
                <div class="empty-icon"><Icon name="log" :size="20" /></div>
                <div class="empty-title">暂无反代请求记录</div>
                <div class="empty-desc">通过本专区入口或全局智能路由发起模型调用后，这里会实时展示伪装报告与代理出口。</div>
              </div>
            </td>
          </tr>
          <tr v-for="l in requestLogs" :key="l.id">
            <td class="mono tabular text-muted">{{ fmtTime(l.created_at) }}</td>
            <td>
              <span class="pill blue" style="margin-right: 6px">{{ l.route_source }}</span>
              <span class="mono" style="font-weight: 600">{{ l.model }}</span>
            </td>
            <td class="tabular">
              <span class="pill" :class="l.status_code >= 200 && l.status_code < 300 ? 'green' : 'red'">
                {{ l.status_code }}
              </span>
              <span class="text-muted" style="margin-left: 6px">{{ l.latency_ms }}ms</span>
            </td>
            <td class="mono tabular">{{ l.input_tokens }} / {{ l.output_tokens }} / {{ l.cached_tokens }}</td>
            <td class="mono">{{ l.proxy_label || 'direct' }}</td>
            <td style="font-size: 12px" class="text-muted">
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
  </section>
</template>
