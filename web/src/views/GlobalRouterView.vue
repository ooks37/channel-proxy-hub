<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channels: any[] }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const routes = ref<any[]>([]);
const runtime = ref<any>({ inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 });
const channelPools = ref<any[]>([]);
const showModal = ref(false);

const form = ref({
  id: '' as string | undefined,
  unifiedModel: '',
  displayName: '',
  aliasesText: '',
  strategy: 'channel-then-expiry',
  stickyTtlSec: 1800,
  queueTimeoutMs: 3000,
  targets: [] as Array<{ channelId: string; upstreamModel: string; priority: number; enabled: boolean }>,
});

async function loadData() {
  try {
    const res = await apiFetch('/api/global-router/routes');
    routes.value = res.routes || [];
    runtime.value = res.runtime || { inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 };
    channelPools.value = res.channelPools || [];
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function openCreate() {
  form.value = {
    id: undefined,
    unifiedModel: '',
    displayName: '',
    aliasesText: '',
    strategy: 'channel-then-expiry',
    stickyTtlSec: 1800,
    queueTimeoutMs: 3000,
    targets: [
      { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 1, enabled: true },
      { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
    ],
  };
  showModal.value = true;
}

function openEdit(r: any) {
  form.value = {
    id: r.id,
    unifiedModel: r.unifiedModel,
    displayName: r.displayName,
    aliasesText: (r.aliases || []).join(', '),
    strategy: r.strategy,
    stickyTtlSec: r.stickyTtlSec,
    queueTimeoutMs: r.queueTimeoutMs,
    targets: (r.targets || []).map((t: any, i: number) => ({
      channelId: t.channelId,
      upstreamModel: t.upstreamModel,
      priority: t.priority ?? i + 1,
      enabled: t.enabled !== false,
    })),
  };
  showModal.value = true;
}

function addTarget() {
  form.value.targets.push({
    channelId: 'workbuddy-cn',
    upstreamModel: form.value.unifiedModel || '',
    priority: form.value.targets.length + 1,
    enabled: true,
  });
}

function moveTarget(idx: number, delta: number) {
  const next = idx + delta;
  if (next < 0 || next >= form.value.targets.length) return;
  const arr = [...form.value.targets];
  const [item] = arr.splice(idx, 1);
  arr.splice(next, 0, item);
  arr.forEach((t, i) => (t.priority = i + 1));
  form.value.targets = arr;
}

function removeTarget(idx: number) {
  form.value.targets.splice(idx, 1);
  form.value.targets.forEach((t, i) => (t.priority = i + 1));
}

async function saveRoute() {
  try {
    await apiFetch('/api/global-router/routes', {
      method: 'POST',
      body: JSON.stringify({
        id: form.value.id,
        unifiedModel: form.value.unifiedModel.trim(),
        displayName: form.value.displayName.trim() || form.value.unifiedModel.trim(),
        aliases: form.value.aliasesText.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        strategy: form.value.strategy,
        stickyTtlSec: Number(form.value.stickyTtlSec),
        queueTimeoutMs: Number(form.value.queueTimeoutMs),
        targets: form.value.targets.map((t, idx) => ({ ...t, priority: idx + 1 })),
      }),
    });
    showModal.value = false;
    emit('notify', '全局模型路由规则已保存');
    await loadData();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function deleteRoute(id: string) {
  if (!confirm('确认删除这条全局路由规则？')) return;
  try {
    await apiFetch(`/api/global-router/routes/${id}`, { method: 'DELETE' });
    emit('notify', '路由规则已删除');
    await loadData();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function channelName(cid: string) {
  return props.channels.find((c) => c.meta.id === cid)?.meta.name || cid;
}

function strategyLabel(s: string) {
  const map: Record<string, string> = {
    'channel-then-expiry': '渠道顺位 + 同渠道快过期积分优先 (FEFO)',
    'global-expiry-first': '跨渠道全局快过期积分优先 (FEFO)',
    'balance-first': '剩余余额最多优先',
    'weighted-rr': '均衡轮询',
  };
  return map[s] || s;
}

function formatExpiry(ts: number | null) {
  if (!ts) return '—';
  const hrs = Math.round((ts - Date.now()) / 3600_000);
  if (hrs <= 0) return '已过期';
  if (hrs < 24) return `${hrs} 小时后过期`;
  return `${Math.round(hrs / 24)} 天后过期`;
}

const gatewayBaseUrl = `${window.location.origin}/v1`;

function copyText(text: string) {
  navigator.clipboard?.writeText(text);
  emit('notify', `已复制：${text}`);
}

onMounted(loadData);
</script>

<template>
  <div>
    <div class="card">
      <div class="card-header">
        <div>
          <h2 style="font-size: 18px">🧭 全局智能路由中枢</h2>
          <p style="color: var(--muted); font-size: 13px; margin-top: 2px">
            统一将不同客户端异名模型映射对外暴露，支持拖拽编排先消耗哪个客户端、快过期积分优先消耗 (FEFO)、会话粘性锁定与高并发防撞车溢出
          </p>
        </div>
        <div class="row">
          <span class="pill blue mono" style="cursor: pointer" @click="copyText(gatewayBaseUrl)">
            统一入口: {{ gatewayBaseUrl }}
          </span>
          <button class="btn primary" @click="openCreate">+ 新增统一模型路由</button>
          <button class="btn" @click="loadData">刷新并发水位</button>
        </div>
      </div>

      <div class="grid-4">
        <div class="stat-card">
          <div class="label">已配置统一模型组</div>
          <div class="value">{{ routes.length }}</div>
        </div>
        <div class="stat-card">
          <div class="label">当前活跃粘性会话</div>
          <div class="value" style="color: #60a5fa">{{ runtime.activeStickySessions }}</div>
        </div>
        <div class="stat-card">
          <div class="label">当前进行中并发流</div>
          <div class="value" style="color: #34d399">
            {{ Object.values(runtime.inFlightByAccount || {}).reduce((a: any, b: any) => a + Number(b), 0) }}
          </div>
        </div>
        <div class="stat-card">
          <div class="label">并发满载排队中</div>
          <div class="value" style="color: #fbbf24">{{ runtime.queuedRequests }}</div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">统一模型异名映射与渠道消耗顺位</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>对外统一模型名 / 别名</th>
              <th>选号策略 (FEFO / 粘性 / 并发)</th>
              <th>客户端消耗顺位 (从 1 开始依次溢出)</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in routes" :key="r.id">
              <td>
                <div class="mono" style="font-weight: 700; color: #fff">{{ r.unifiedModel }}</div>
                <div style="font-size: 11px; color: var(--muted); margin-top: 3px">
                  别名: {{ (r.aliases || []).join(', ') || '无' }}
                </div>
              </td>
              <td>
                <div class="pill amber" style="display: inline-block; margin-bottom: 4px">
                  {{ strategyLabel(r.strategy) }}
                </div>
                <div style="font-size: 12px; color: var(--muted)">
                  粘性 TTL: {{ Math.round(r.stickyTtlSec / 60) }} 分钟 · 满载排队: {{ r.queueTimeoutMs }}ms
                </div>
              </td>
              <td>
                <div v-for="(t, i) in r.targets" :key="i" style="margin-bottom: 4px; font-size: 12px">
                  <span class="pill blue" style="margin-right: 6px">#{{ i + 1 }}</span>
                  <strong>{{ channelName(t.channelId) }}</strong>
                  <span style="color: var(--muted)"> ➔ </span>
                  <span class="mono" style="color: #34d399">{{ t.upstreamModel }}</span>
                </div>
              </td>
              <td>
                <div class="row">
                  <button class="btn sm" @click="openEdit(r)">编排顺位</button>
                  <button class="btn sm danger" @click="deleteRoute(r.id)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">8 大反代专区实时并发水位与最近积分过期预警</div>
      </div>
      <div class="grid-4">
        <div v-for="p in channelPools" :key="p.channelId" class="stat-card">
          <div style="font-weight: 600; margin-bottom: 4px">{{ p.channelName }}</div>
          <div style="font-size: 12px; color: var(--muted)">
            启用账号: <strong style="color: var(--text)">{{ p.enabledAccounts }}</strong> ·
            并发水位: <strong style="color: #34d399">{{ p.inFlightTotal }} / {{ p.maxCapTotal }}</strong>
          </div>
          <div style="font-size: 12px; color: #fbbf24; margin-top: 4px">
            最近过期: {{ formatExpiry(p.soonestExpiry) }}
          </div>
        </div>
      </div>
    </div>

    <div v-if="showModal" class="modal-mask" @click.self="showModal = false">
      <div class="modal-box" style="max-width: 680px">
        <h3 style="margin-bottom: 14px">编排全局统一模型路由</h3>
        <div class="grid-2">
          <div class="field">
            <label>对外统一模型名 (客户端调用时的 model)</label>
            <input v-model="form.unifiedModel" class="input mono" placeholder="如 deepseek-v4.1-flash" />
          </div>
          <div class="field">
            <label>兼容别名 (逗号分隔)</label>
            <input v-model="form.aliasesText" class="input mono" placeholder="deepseek-flash, deepseek-v4-flash" />
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>账号与渠道消耗策略</label>
            <select v-model="form.strategy" class="select">
              <option value="channel-then-expiry">先按渠道顺位，同渠道内快过期积分优先 (FEFO)</option>
              <option value="global-expiry-first">跨渠道全局快过期积分优先 (FEFO)</option>
              <option value="balance-first">先按渠道顺位，余额最多优先</option>
              <option value="weighted-rr">先按渠道顺位，均衡轮询</option>
            </select>
          </div>
          <div class="grid-2">
            <div class="field">
              <label>会话粘性 TTL (秒)</label>
              <input v-model.number="form.stickyTtlSec" type="number" class="input" />
            </div>
            <div class="field">
              <label>全满排队上限 (ms)</label>
              <input v-model.number="form.queueTimeoutMs" type="number" class="input" />
            </div>
          </div>
        </div>

        <div class="field">
          <div class="row" style="justify-content: space-between; margin-bottom: 6px">
            <label style="margin: 0">目标客户端消耗先后顺位（序号越小越先消耗）</label>
            <button class="btn sm primary" @click="addTarget">+ 添加目标渠道</button>
          </div>
          <div
            v-for="(t, idx) in form.targets"
            :key="idx"
            class="row"
            style="margin-bottom: 8px; background: var(--bg); padding: 8px; border-radius: 8px; border: 1px solid var(--border)"
          >
            <span class="pill blue">#{{ idx + 1 }}</span>
            <select v-model="t.channelId" class="select" style="width: 170px">
              <option v-for="ch in channels" :key="ch.meta.id" :value="ch.meta.id">
                {{ ch.meta.name }}
              </option>
            </select>
            <input
              v-model="t.upstreamModel"
              class="input mono"
              style="flex: 1"
              placeholder="该客户端上游真实模型 ID"
            />
            <button class="btn sm" @click="moveTarget(idx, -1)">↑</button>
            <button class="btn sm" @click="moveTarget(idx, 1)">↓</button>
            <button class="btn sm danger" @click="removeTarget(idx)">删</button>
          </div>
        </div>

        <div class="row" style="justify-content: flex-end; margin-top: 14px">
          <button class="btn" @click="showModal = false">取消</button>
          <button class="btn primary" @click="saveRoute">保存路由规则</button>
        </div>
      </div>
    </div>
  </div>
</template>
