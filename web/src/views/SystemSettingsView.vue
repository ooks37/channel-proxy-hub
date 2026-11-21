<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const props = defineProps<{ initialChannels?: any[] }>();
const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
  (e: 'open-proxies'): void;
  (e: 'open-pod', channelId: string): void;
}>();

function toEditableRows(list: any[]) {
  return (list || []).map((c: any) => ({
    ...c,
    editApiKey: c.config?.apiKey || '',
    editConcurrency: c.config?.defaultMaxConcurrency || 2,
    editStickyMin: Math.round((c.config?.sessionAffinityTtlSec || 1800) / 60),
  }));
}

const activeTab = ref<'endpoints' | 'import' | 'system'>('endpoints');
const channels = ref<any[]>(toEditableRows(props.initialChannels || []));
const health = ref<any>(null);
const authStatus = ref<any>(null);
const copiedId = ref('');
const savingChannelId = ref('');

const importJsonText = ref('');
const importing = ref(false);
const importResult = ref<any>(null);

const origin = typeof window !== 'undefined' ? window.location.origin : '';

async function loadSettingsData() {
  try {
    const [chRes, hRes, aRes] = await Promise.all([
      apiFetch('/api/channels'),
      fetch('/health').then((r) => r.json()).catch(() => null),
      apiFetch('/api/auth/status').catch(() => null),
    ]);
    channels.value = toEditableRows(chRes.channels || []);
    health.value = hRes;
    authStatus.value = aRes;
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function saveChannelConfig(ch: any) {
  savingChannelId.value = ch.meta.id;
  try {
    await apiFetch(`/api/channels/${ch.meta.id}/config`, {
      method: 'PATCH',
      body: JSON.stringify({
        apiKey: ch.editApiKey.trim() || undefined,
        defaultMaxConcurrency: Math.max(1, Number(ch.editConcurrency || 2)),
        sessionAffinityTtlSec: Math.max(60, Number(ch.editStickyMin || 30) * 60),
      }),
    });
    emit('notify', `${ch.meta.name} 密钥与默认参数已保存`);
    emit('refresh-sidebar');
    await loadSettingsData();
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    savingChannelId.value = '';
  }
}

function regenerateKey(ch: any) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  ch.editApiKey = `sk-${ch.meta.id}-${hex}`;
}

async function copyField(text: string, key: string, label: string) {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败');
  if (ok) {
    copiedId.value = key;
    setTimeout(() => {
      if (copiedId.value === key) copiedId.value = '';
    }, 1600);
  }
}

async function runAutoImport() {
  if (!importJsonText.value.trim()) return;
  importing.value = true;
  importResult.value = null;
  try {
    const parsed = JSON.parse(importJsonText.value);
    const list = Array.isArray(parsed) ? parsed : parsed.accounts || [];
    const res = await apiFetch('/api/global/import-legacy', {
      method: 'POST',
      body: JSON.stringify({ accounts: list }),
    });
    importResult.value = res;
    importJsonText.value = '';
    emit(
      'notify',
      `一键分舱导入完成：共导入 ${res.importedCount} 个账号，代理池新增 ${res.proxiesCreated} 节点`
    );
    emit('refresh-sidebar');
    await loadSettingsData();
  } catch (err: any) {
    emit('notify', `导入失败：${err.message}`);
  } finally {
    importing.value = false;
  }
}

onMounted(loadSettingsData);
</script>

<template>
  <div style="--pod-accent: #334155; --pod-tint: #f1f5f9">
    <header class="page-header">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              style="background: #f1f5f9; color: #334155; border-color: #cbd5e1"
            >
              <Icon name="settings" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">系统设置</h1>
                <span class="pill">入口密钥管理</span>
                <span class="pill blue">旧版一键分舱导入</span>
                <span class="pill green">安全与运行状态</span>
              </div>
              <p class="page-desc">
                统一管理各反代专区 API Key、默认并发与会话粘性参数、旧版账号一键自动分舱导入以及服务运行状态。
              </p>
            </div>
          </div>
          <div class="header-actions">
            <button class="btn sm" style="height: 32px" @click="loadSettingsData">
              <Icon name="refresh" :size="14" />
              刷新状态
            </button>
          </div>
        </div>

        <nav class="tabs-bar">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'endpoints' }"
            @click="activeTab = 'endpoints'"
          >
            <Icon name="key" :size="14" />
            <span>入口与默认参数</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'import' }"
            @click="activeTab = 'import'"
          >
            <Icon name="upload" :size="14" />
            <span>旧版一键分舱导入</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'system' }"
            @click="activeTab = 'system'"
          >
            <Icon name="server" :size="14" />
            <span>安全与运行信息</span>
          </button>
        </nav>
      </div>
    </header>

    <div class="workspace-body">
      <!-- Tab 1: All Endpoints, Keys & Default Params -->
      <section v-if="activeTab === 'endpoints'" class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">全站反代入口、API Key 与默认并发参数</div>
            <div class="panel-subtitle">统一复制或重置各专区调用密钥，并调整默认并发数与粘性时长</div>
          </div>
          <button
            class="btn sm"
            @click="copyField(`${origin}/v1`, 'global-v1', '全局路由入口 /v1')"
          >
            <Icon :name="copiedId === 'global-v1' ? 'check' : 'copy'" :size="13" />
            复制全局入口 {{ origin }}/v1
          </button>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>反代专区</th>
                <th>专区独立入口</th>
                <th>专区 API Key（可自定义/重置）</th>
                <th style="width: 100px">默认并发</th>
                <th style="width: 110px">粘性(分钟)</th>
                <th style="width: 195px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="ch in channels" :key="ch.meta.id">
                <td style="white-space: nowrap">
                  <button
                    type="button"
                    class="row"
                    style="background: none; border: none; cursor: pointer; padding: 0; gap: 8px"
                    @click="emit('open-pod', ch.meta.id)"
                  >
                    <span
                      class="ch-badge"
                      style="width: 24px; height: 24px; font-size: 10px"
                      :style="{
                        background: getChannelBrand(ch.meta.id).bg,
                        color: getChannelBrand(ch.meta.id).color,
                        borderColor: getChannelBrand(ch.meta.id).border,
                      }"
                    >
                      {{ getChannelBrand(ch.meta.id).icon }}
                    </span>
                    <strong style="color: var(--ink)">{{ ch.meta.name }}</strong>
                  </button>
                </td>
                <td class="mono" style="white-space: nowrap">
                  <button
                    type="button"
                    class="endpoint-pill mono"
                    style="height: 26px; padding: 2px 8px"
                    :class="{ copied: copiedId === `u-${ch.meta.id}` }"
                    @click="copyField(`${origin}/${ch.meta.id}/v1`, `u-${ch.meta.id}`, `${ch.meta.name} Base URL`)"
                  >
                    <span>/{{ ch.meta.id }}/v1</span>
                    <Icon :name="copiedId === `u-${ch.meta.id}` ? 'check' : 'copy'" :size="11" />
                  </button>
                </td>
                <td style="min-width: 240px">
                  <input v-model="ch.editApiKey" class="input mono" style="padding: 5px 8px" />
                </td>
                <td>
                  <input
                    v-model.number="ch.editConcurrency"
                    type="number"
                    min="1"
                    max="50"
                    class="input tabular"
                    style="padding: 5px 8px; text-align: center"
                  />
                </td>
                <td>
                  <input
                    v-model.number="ch.editStickyMin"
                    type="number"
                    min="1"
                    max="1440"
                    class="input tabular"
                    style="padding: 5px 8px; text-align: center"
                  />
                </td>
                <td>
                  <div class="row" style="gap: 5px">
                    <button
                      class="btn sm"
                      title="复制当前 Key"
                      @click="copyField(ch.editApiKey, `k-${ch.meta.id}`, `${ch.meta.name} Key`)"
                    >
                      <Icon :name="copiedId === `k-${ch.meta.id}` ? 'check' : 'copy'" :size="12" />
                    </button>
                    <button class="btn sm" title="生成随机 Key" @click="regenerateKey(ch)">随机</button>
                    <button
                      class="btn primary sm"
                      :disabled="savingChannelId === ch.meta.id"
                      @click="saveChannelConfig(ch)"
                    >
                      {{ savingChannelId === ch.meta.id ? '...' : '保存' }}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Tab 2: One-click Legacy Auto-Dispatch Import -->
      <section v-else-if="activeTab === 'import'" class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">旧版 Agent2API / Omni 账号一键自动分舱导入</div>
            <div class="panel-subtitle">
              粘贴一次完整 accounts.json，自动识别所属渠道并分别入库至对应反代专区，同时将代理自动去重沉淀至全局代理池
            </div>
          </div>
          <button class="btn sm" @click="emit('open-proxies')">
            <Icon name="shield" :size="13" />
            查看全局代理池
          </button>
        </div>
        <div class="panel-body">
          <div class="field">
            <label>accounts.json 内容（数组或含 accounts 字段的对象）</label>
            <textarea
              v-model="importJsonText"
              rows="10"
              class="textarea mono"
              placeholder='[{"name":"wb-1","provider":"workbuddy","endpoint":"https://www.codebuddy.cn","accessToken":"...","proxy":"socks5h://user:pass@1.2.3.4:1080"}]'
            ></textarea>
          </div>
          <button class="btn primary" :disabled="importing || !importJsonText.trim()" @click="runAutoImport">
            <Icon name="upload" :size="14" />
            {{ importing ? '分舱解析导入中...' : '一键自动分舱导入' }}
          </button>

          <div
            v-if="importResult"
            style="
              margin-top: 16px;
              padding: 14px 16px;
              background: var(--surface-subtle);
              border: 1px solid var(--border);
              border-radius: 10px;
            "
          >
            <div class="row" style="margin-bottom: 10px">
              <span class="pill green">导入账号 {{ importResult.importedCount }} 个</span>
              <span class="pill blue">代理池新增 {{ importResult.proxiesCreated }} 节点</span>
              <span v-if="importResult.skippedCount" class="pill amber">跳过 {{ importResult.skippedCount }} 条</span>
            </div>
            <div v-if="Object.keys(importResult.byChannel || {}).length" class="row" style="margin-bottom: 8px">
              <span
                v-for="(cnt, cid) in importResult.byChannel"
                :key="cid"
                class="pill"
                :style="{
                  background: getChannelBrand(String(cid)).bg,
                  color: getChannelBrand(String(cid)).color,
                  borderColor: getChannelBrand(String(cid)).border,
                }"
              >
                {{ cid }}: +{{ cnt }}
              </span>
            </div>
            <div v-if="importResult.errors?.length" class="code-block" style="margin-top: 8px">
              {{ importResult.errors.join('\n') }}
            </div>
          </div>
        </div>
      </section>

      <!-- Tab 3: Security & Runtime Info -->
      <div v-else class="grid-2">
        <section class="panel" style="margin-bottom: 0">
          <div class="panel-header">
            <div class="panel-title">运行与隔离状态</div>
          </div>
          <div class="panel-body">
            <div class="sub-card" style="margin-bottom: 10px">
              <div class="row" style="justify-content: space-between">
                <span class="text-muted">网关服务状态</span>
                <span class="pill" :class="health?.ok ? 'green' : 'red'">
                  {{ health?.ok ? '运行正常 (Online)' : '异常' }}
                </span>
              </div>
              <div class="row tabular" style="justify-content: space-between; font-size: 12px">
                <span class="text-muted">已注册独立反代舱</span>
                <strong>{{ health?.channels ?? 8 }} 个</strong>
              </div>
              <div class="row tabular" style="justify-content: space-between; font-size: 12px">
                <span class="text-muted">本次连续运行时长</span>
                <strong>{{ health?.uptimeSec != null ? `${health.uptimeSec} 秒` : '—' }}</strong>
              </div>
            </div>

            <div class="sub-card">
              <div class="row" style="justify-content: space-between">
                <span class="text-muted">出站代理安全策略</span>
                <span class="pill green">Fail-Closed 强熔断</span>
              </div>
              <p style="font-size: 12px; color: var(--muted)">
                任意已绑定代理的账号，其对话、SSE 流、每日签到、活动领取、余额刷新与远程登录均严格走绑定代理（支持 socks5h 远端 DNS），代理异常时立即熔断报错，绝不回退服务器直连 IP。
              </p>
            </div>
          </div>
        </section>

        <section class="panel" style="margin-bottom: 0">
          <div class="panel-header">
            <div class="panel-title">访问鉴权与部署环境变量</div>
          </div>
          <div class="panel-body">
            <div class="sub-card" style="margin-bottom: 10px">
              <div class="row" style="justify-content: space-between">
                <span class="text-muted">控制台密码保护 (ADMIN_PASSWORD)</span>
                <span class="pill" :class="authStatus?.passwordEnabled ? 'green' : 'amber'">
                  {{ authStatus?.passwordEnabled ? '已启用密码登录' : '未设置（开放模式）' }}
                </span>
              </div>
              <p style="font-size: 12px; color: var(--muted)">
                建议公网部署时在服务器环境变量中配置 <code class="mono">ADMIN_PASSWORD</code> 与
                <code class="mono">GLOBAL_GATEWAY_KEY</code> 以同时保护管理后台和对外 <code class="mono">/v1</code> 接口。
              </p>
            </div>
            <div class="code-block">ADMIN_PASSWORD=your-strong-password
GLOBAL_GATEWAY_KEY=sk-global-your-key
REQUIRE_CHANNEL_API_KEY=true</div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
