<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard, formatExpiryCountdown } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const props = defineProps<{ channels: any[] }>();
const emit = defineEmits<{ (e: 'notify', msg: string): void }>();

const routes = ref<any[]>([]);
const runtime = ref<any>({ inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 });
const channelPools = ref<any[]>([]);
const showModal = ref(false);
const showSnippet = ref(false);
const copiedGateway = ref(false);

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

const origin = typeof window !== 'undefined' ? window.location.origin : '';
const gatewayBaseUrl = `${origin}/v1`;
const totalInFlight = computed(() =>
  Object.values(runtime.value.inFlightByAccount || {}).reduce((a: number, b: any) => a + Number(b), 0)
);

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
    'channel-then-expiry': '顺位渠道 + 快过期先耗 (FEFO)',
    'global-expiry-first': '跨渠道快过期优先 (FEFO)',
    'balance-first': '余额最多优先',
    'weighted-rr': '加权均衡轮询',
  };
  return map[s] || s;
}

async function copyText(text: string, label: string, markGateway = false) {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败');
  if (ok && markGateway) {
    copiedGateway.value = true;
    setTimeout(() => {
      copiedGateway.value = false;
    }, 1800);
  }
}

const globalCurlExample = computed(
  () => `curl -X POST "${gatewayBaseUrl}/chat/completions" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer YOUR_GLOBAL_GATEWAY_KEY" \\
  -d '{
    "model": "${routes.value[0]?.unifiedModel || 'deepseek-v4.1-flash'}",
    "stream": true,
    "messages": [{"role": "user", "content": "Hello"}]
  }'`
);

onMounted(loadData);
</script>

<template>
  <div style="--pod-accent: #1d4ed8; --pod-tint: #eff6ff">
    <header class="page-header" style="padding-bottom: 16px">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              style="background: #dbeafe; color: #1d4ed8; border-color: #bfdbfe"
            >
              <Icon name="route" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">全局智能路由中枢</h1>
                <span class="pill blue">异名同模映射</span>
                <span class="pill amber">FEFO 快过期优先</span>
                <span class="pill green">会话粘性 + 并发溢出</span>
              </div>
              <p class="page-desc">
                统一对外提供 OpenAI 兼容入口，按顺位优先消耗即将过期的积分额度并防止单号并发碰撞。
              </p>
            </div>
          </div>

          <div class="header-actions">
            <button
              type="button"
              class="endpoint-pill mono"
              :class="{ copied: copiedGateway }"
              :title="`点击复制全局入口：${gatewayBaseUrl}`"
              @click="copyText(gatewayBaseUrl, '全局统一路由地址', true)"
            >
              <span class="ep-label">Gateway</span>
              <span class="ep-val">/v1</span>
              <Icon :name="copiedGateway ? 'check' : 'copy'" :size="13" />
            </button>
            <button type="button" class="btn sm" style="height: 32px" @click="showSnippet = true">
              <Icon name="code" :size="14" />
              调用示例
            </button>
            <button type="button" class="btn sm" style="height: 32px" @click="loadData">
              <Icon name="refresh" :size="14" />
              刷新水位
            </button>
            <button type="button" class="btn primary sm" style="height: 32px" @click="openCreate">
              <Icon name="plus" :size="14" />
              新增模型路由
            </button>
          </div>
        </div>
      </div>
    </header>

    <div class="workspace-body">
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">统一模型路由组</div>
          <div class="kpi-value">{{ routes.length }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">活跃粘性会话 (Prompt Cache)</div>
          <div class="kpi-value text-accent">{{ runtime.activeStickySessions }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">当前进行中并发流</div>
          <div class="kpi-value text-emerald">{{ totalInFlight }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">满载排队缓冲</div>
          <div class="kpi-value text-amber">{{ runtime.queuedRequests }}</div>
        </div>
      </div>

      <section class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">统一模型异名映射与消耗瀑布流</div>
            <div class="panel-subtitle">上游客户端满载或额度耗尽时，首字节前自动无缝切至下一顺位</div>
          </div>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>对外统一模型 / 别名</th>
                <th>调度策略与粘性</th>
                <th>客户端消耗顺位</th>
                <th style="width: 140px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!routes.length">
                <td colspan="4">
                  <div class="empty-state">
                    <div class="empty-icon"><Icon name="route" :size="20" /></div>
                    <div class="empty-title">暂无全局路由规则</div>
                    <div class="empty-desc">创建统一模型名并编排多个客户端渠道的上游模型顺位。</div>
                    <button class="btn primary sm" style="margin-top: 6px" @click="openCreate">
                      <Icon name="plus" :size="14" />
                      新增模型路由
                    </button>
                  </div>
                </td>
              </tr>
              <tr v-for="r in routes" :key="r.id">
                <td style="min-width: 190px">
                  <div class="mono" style="font-weight: 700; color: var(--ink); font-size: 13px">
                    {{ r.unifiedModel }}
                  </div>
                  <div style="font-size: 11px; color: var(--muted); margin-top: 3px">
                    别名：{{ (r.aliases || []).join(', ') || '无' }}
                  </div>
                </td>
                <td style="min-width: 220px">
                  <span class="pill amber" style="margin-bottom: 4px">
                    {{ strategyLabel(r.strategy) }}
                  </span>
                  <div class="tabular" style="font-size: 12px; color: var(--muted)">
                    粘性 {{ Math.round(r.stickyTtlSec / 60) }} 分钟 · 排队上限 {{ r.queueTimeoutMs }}ms
                  </div>
                </td>
                <td>
                  <div class="flow-chain">
                    <template v-for="(t, i) in r.targets" :key="i">
                      <div class="flow-node">
                        <span class="flow-step">#{{ i + 1 }}</span>
                        <span :style="{ color: getChannelBrand(t.channelId).color, fontWeight: 700 }">
                          {{ channelName(t.channelId) }}
                        </span>
                        <span class="mono" style="color: var(--muted)">{{ t.upstreamModel }}</span>
                      </div>
                      <span v-if="i < r.targets.length - 1" class="flow-arrow">
                        <Icon name="arrow-right" :size="13" />
                      </span>
                    </template>
                  </div>
                </td>
                <td>
                  <div class="row">
                    <button class="btn sm" @click="openEdit(r)">编排</button>
                    <button class="btn sm danger" @click="deleteRoute(r.id)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">8 大反代专区实时并发水位与过期预警</div>
            <div class="panel-subtitle">各专区账号与代理严格隔离，此处仅汇聚实时容量指标</div>
          </div>
        </div>
        <div class="panel-body">
          <div class="grid-4">
            <div v-for="p in channelPools" :key="p.channelId" class="sub-card">
              <div class="row" style="justify-content: space-between">
                <div class="row" style="gap: 8px">
                  <span
                    class="ch-badge"
                    style="width: 24px; height: 24px; font-size: 10px"
                    :style="{
                      background: getChannelBrand(p.channelId).bg,
                      color: getChannelBrand(p.channelId).color,
                      borderColor: getChannelBrand(p.channelId).border,
                    }"
                  >
                    {{ getChannelBrand(p.channelId).icon }}
                  </span>
                  <strong style="font-size: 13px; color: var(--ink)">{{ p.channelName }}</strong>
                </div>
                <span class="pill" :class="p.enabledAccounts > 0 ? 'green' : ''">
                  {{ p.enabledAccounts }} 号
                </span>
              </div>
              <div>
                <div class="row tabular" style="justify-content: space-between; font-size: 12px; color: var(--muted)">
                  <span>并发占用</span>
                  <span>
                    <strong class="text-emerald">{{ p.inFlightTotal }}</strong> / {{ p.maxCapTotal }}
                  </span>
                </div>
                <div class="progress-track">
                  <div
                    class="progress-fill"
                    :style="{
                      width: `${p.maxCapTotal > 0 ? Math.min(100, Math.round((p.inFlightTotal / p.maxCapTotal) * 100)) : 0}%`,
                      background: getChannelBrand(p.channelId).color,
                    }"
                  ></div>
                </div>
              </div>
              <div
                style="font-size: 11px"
                :class="formatExpiryCountdown(p.soonestExpiry).urgent ? 'text-amber' : 'text-muted'"
              >
                最近到期：{{ formatExpiryCountdown(p.soonestExpiry).text }}
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <div v-if="showModal" class="modal-mask" @click.self="showModal = false">
      <div class="modal-box" style="max-width: 700px">
        <div class="modal-header">
          <div class="modal-title">编排全局统一模型路由</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>对外统一模型名 (客户端调用的 model)</label>
            <input v-model="form.unifiedModel" class="input mono" placeholder="如 deepseek-v4.1-flash" />
          </div>
          <div class="field">
            <label>兼容别名 (逗号分隔)</label>
            <input v-model="form.aliasesText" class="input mono" placeholder="deepseek-flash, deepseek-v4-flash" />
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>选号与耗号策略</label>
            <select v-model="form.strategy" class="select">
              <option value="channel-then-expiry">先按渠道顺位，同渠道内快过期积分优先 (FEFO)</option>
              <option value="global-expiry-first">跨渠道全局快过期积分优先 (FEFO)</option>
              <option value="balance-first">先按渠道顺位，余额最多优先</option>
              <option value="weighted-rr">加权均衡轮询</option>
            </select>
          </div>
          <div class="grid-2" style="gap: 10px">
            <div class="field">
              <label>会话粘性 TTL (秒)</label>
              <input v-model.number="form.stickyTtlSec" type="number" class="input tabular" />
            </div>
            <div class="field">
              <label>满载排队上限 (ms)</label>
              <input v-model.number="form.queueTimeoutMs" type="number" class="input tabular" />
            </div>
          </div>
        </div>

        <div class="field">
          <div class="row" style="justify-content: space-between; margin-bottom: 8px">
            <label style="margin: 0">目标客户端消耗顺位（序号越小越优先消耗）</label>
            <button class="btn sm" @click="addTarget">
              <Icon name="plus" :size="13" />
              添加目标渠道
            </button>
          </div>
          <div
            v-for="(t, idx) in form.targets"
            :key="idx"
            class="row"
            style="
              margin-bottom: 8px;
              background: var(--surface-subtle);
              padding: 8px 10px;
              border-radius: 8px;
              border: 1px solid var(--border);
            "
          >
            <span class="pill blue tabular">#{{ idx + 1 }}</span>
            <select v-model="t.channelId" class="select" style="width: 175px">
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
            <button class="btn sm" title="上移" @click="moveTarget(idx, -1)">↑</button>
            <button class="btn sm" title="下移" @click="moveTarget(idx, 1)">↓</button>
            <button class="btn sm danger" @click="removeTarget(idx)">删</button>
          </div>
        </div>

        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="showModal = false">取消</button>
          <button class="btn primary" @click="saveRoute">保存路由规则</button>
        </div>
      </div>
    </div>

    <div v-if="showSnippet" class="modal-mask" @click.self="showSnippet = false">
      <div class="modal-box">
        <div class="modal-header">
          <div class="modal-title">全局智能路由调用示例</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showSnippet = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="code-block">{{ globalCurlExample }}</div>
        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="showSnippet = false">关闭</button>
          <button class="btn primary" @click="copyText(globalCurlExample, '调用示例')">
            <Icon name="copy" :size="14" />
            复制命令
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
