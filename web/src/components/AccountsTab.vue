<script setup lang="ts">
import { ref, onUnmounted } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channelMeta: any; accounts: any[]; proxies: any[] }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const showRemoteLogin = ref(false);
const showManualAdd = ref(false);
const showImportModal = ref(false);
const importJsonText = ref('');

// Remote Headless Linux Login State
const loginForm = ref({
  mode: props.channelMeta.loginModes?.[0]?.id || 'token',
  proxyMode: 'bound' as 'bound' | 'direct',
  proxyId: '',
  accountName: '',
  phone: '',
  password: '',
  smsCode: '',
  accessToken: '',
});
const activeLoginSession = ref<any>(null);
const pastedCallbackUrl = ref('');
const loginBusy = ref(false);
let pollTimer: ReturnType<typeof setInterval> | null = null;

// Manual Token Add State
const manualForm = ref({
  name: '',
  proxyMode: 'direct' as 'bound' | 'direct',
  proxyId: '',
  maxConcurrency: props.channelMeta.defaultMaxConcurrency || 2,
  credentials: {} as Record<string, string>,
});

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

onUnmounted(stopPolling);

function openRemoteLogin() {
  stopPolling();
  activeLoginSession.value = null;
  pastedCallbackUrl.value = '';
  const defaultProxy = props.proxies[0]?.id || '';
  loginForm.value = {
    mode: props.channelMeta.loginModes?.[0]?.id || 'token',
    proxyMode: defaultProxy ? 'bound' : 'direct',
    proxyId: defaultProxy,
    accountName: '',
    phone: '',
    password: '',
    smsCode: '',
    accessToken: '',
  };
  showRemoteLogin.value = true;
}

function openManualAdd() {
  const creds: Record<string, string> = {};
  for (const f of props.channelMeta.authFields || []) {
    creds[f.key] = f.default || '';
  }
  const defaultProxy = props.proxies[0]?.id || '';
  manualForm.value = {
    name: '',
    proxyMode: defaultProxy ? 'bound' : 'direct',
    proxyId: defaultProxy,
    maxConcurrency: props.channelMeta.defaultMaxConcurrency || 2,
    credentials: creds,
  };
  showManualAdd.value = true;
}

async function startRemoteLogin() {
  loginBusy.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/login/start`, {
      method: 'POST',
      body: JSON.stringify(loginForm.value),
    });
    activeLoginSession.value = res;
    if (res.status === 'completed') {
      emit('notify', `登录成功，账号已绑定代理入库！`);
      showRemoteLogin.value = false;
      emit('refresh');
      return;
    }
    if (res.mode === 'poll') {
      pollTimer = setInterval(async () => {
        try {
          const st = await apiFetch(`/api/channels/${props.channelMeta.id}/login/status/${res.loginId}`);
          activeLoginSession.value = st.session;
          if (st.session.status === 'completed') {
            stopPolling();
            emit('notify', '远程云端轮询登录成功，账号已入库！');
            showRemoteLogin.value = false;
            emit('refresh');
          } else if (st.session.status === 'failed' || st.session.status === 'canceled') {
            stopPolling();
            emit('notify', st.session.error || '登录已中止');
          }
        } catch {
          // ignore transient poll error
        }
      }, 2500);
    }
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loginBusy.value = false;
  }
}

async function submitPastedCallback() {
  if (!activeLoginSession.value?.loginId || !pastedCallbackUrl.value.trim()) return;
  loginBusy.value = true;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/login/submit-callback`, {
      method: 'POST',
      body: JSON.stringify({
        loginId: activeLoginSession.value.loginId,
        callbackUrl: pastedCallbackUrl.value.trim(),
      }),
    });
    emit('notify', '回调链接换证成功，账号已绑定代理入库！');
    showRemoteLogin.value = false;
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    loginBusy.value = false;
  }
}

async function createManualAccount() {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts`, {
      method: 'POST',
      body: JSON.stringify(manualForm.value),
    });
    showManualAdd.value = false;
    emit('notify', '账号已添加');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function onChangeProxyBinding(acc: any, value: string) {
  try {
    const proxyMode = value === '__direct__' ? 'direct' : 'bound';
    const proxyId = proxyMode === 'bound' ? value : null;
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ proxyMode, proxyId }),
    });
    emit('notify', `账号 ${acc.name} 全链路代理出口已更新（对话/签到/活动均生效）`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function closeRemoteLogin() {
  stopPolling();
  const lid = activeLoginSession.value?.loginId;
  if (lid && activeLoginSession.value?.status === 'pending') {
    try {
      await apiFetch(`/api/channels/${props.channelMeta.id}/login/cancel/${lid}`, { method: 'POST', body: '{}' });
    } catch {
      // ignore
    }
  }
  activeLoginSession.value = null;
  showRemoteLogin.value = false;
}

async function onChangeMaxConcurrency(acc: any, val: number) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ maxConcurrency: Math.max(1, val) }),
    });
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function toggleEnabled(acc: any) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !acc.enabled }),
    });
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function deleteAccount(acc: any) {
  if (!confirm(`确定删除账号 ${acc.name}？`)) return;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/${acc.id}`, { method: 'DELETE' });
    emit('notify', '账号已删除');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function importLegacyJson() {
  try {
    const parsed = JSON.parse(importJsonText.value);
    const list = Array.isArray(parsed) ? parsed : parsed.accounts || [];
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/accounts/import-legacy`, {
      method: 'POST',
      body: JSON.stringify({ accounts: list }),
    });
    showImportModal.value = false;
    importJsonText.value = '';
    emit('notify', `仅导入属于 ${props.channelMeta.name} 的账号 ${res.importedCount} 个（跳过别家 ${res.skippedCount} 个）`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', `JSON 解析或导入失败: ${err.message}`);
  }
}

function formatExpiry(ts: number | null) {
  if (!ts) return '—';
  const diffHrs = Math.round((ts - Date.now()) / 3600_000);
  if (diffHrs <= 0) return '已过期';
  if (diffHrs < 24) return `${diffHrs}h 后过期`;
  return `${Math.round(diffHrs / 24)}天后过期`;
}
</script>

<template>
  <div class="card">
    <div class="card-header">
      <div>
        <div class="card-title">{{ channelMeta.name }} 专属账号池与全链路代理绑定</div>
        <div style="font-size: 12px; color: var(--muted)">
          每个账号一旦绑定代理（支持 socks5h 远端 DNS），其对话、签到、领取与所有活动 100% 强制走该代理且断连熔断绝不回退直连
        </div>
      </div>
      <div class="row">
        <button class="btn primary" @click="openRemoteLogin">🌐 Linux 远程登录上号</button>
        <button class="btn" @click="openManualAdd">+ 手动录入凭证</button>
        <button class="btn" @click="showImportModal = true">📥 从旧版按专区导入</button>
      </div>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>账号名称 / 设备指纹</th>
            <th>全链路绑定代理（对话+签到+活动）</th>
            <th>余额 / 最近到期 (FEFO)</th>
            <th>并发水位</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="accounts.length === 0">
            <td colspan="6" style="text-align: center; color: var(--muted); padding: 28px">
              本专区还没有账号，点击右上角「Linux 远程登录上号」或「手动录入凭证」添加。
            </td>
          </tr>
          <tr v-for="acc in accounts" :key="acc.id">
            <td>
              <div style="font-weight: 600">{{ acc.name }}</div>
              <div class="mono" style="font-size: 11px; color: var(--muted)">
                ID: {{ acc.id }}
              </div>
              <div v-if="acc.fingerprint?.deviceId || acc.fingerprint?.deviceMid" class="mono" style="font-size: 11px; color: #60a5fa">
                指纹: {{ (acc.fingerprint.deviceMid || acc.fingerprint.deviceId).slice(0, 14) }}...
              </div>
            </td>
            <td style="min-width: 220px">
              <select
                class="select"
                :value="acc.proxyMode === 'bound' && acc.proxyId ? acc.proxyId : '__direct__'"
                @change="onChangeProxyBinding(acc, ($event.target as HTMLSelectElement).value)"
              >
                <option value="__direct__">⚡ 本机/服务器直连 (Direct)</option>
                <option
                  v-if="acc.proxyMode === 'bound' && acc.proxyId && !proxies.some((p) => p.id === acc.proxyId)"
                  :value="acc.proxyId"
                >
                  ⚠️ 已删除代理 ({{ acc.proxyId }}) — Fail-Closed 阻断中
                </option>
                <option v-for="px in proxies" :key="px.id" :value="px.id">
                  🛡️ [{{ px.protocol }}] {{ px.label }} ({{ px.host }}:{{ px.port }})
                </option>
              </select>
              <div v-if="acc.proxyMode === 'bound'" style="font-size: 11px; color: #34d399; margin-top: 3px">
                Fail-Closed 强绑已启用（绝不回退直连）
              </div>
            </td>
            <td>
              <div style="font-weight: 600">
                {{ acc.remainCredits != null ? acc.remainCredits : '—' }}
              </div>
              <div style="font-size: 11px; color: #fbbf24">
                {{ formatExpiry(acc.nearestExpiryAt) }}
              </div>
            </td>
            <td>
              <div class="row">
                <span class="pill blue">{{ acc.inFlight || 0 }} /</span>
                <input
                  type="number"
                  min="1"
                  max="50"
                  class="input"
                  style="width: 64px; padding: 3px 6px"
                  :value="acc.maxConcurrency"
                  @change="onChangeMaxConcurrency(acc, Number(($event.target as HTMLInputElement).value))"
                />
              </div>
            </td>
            <td>
              <span class="pill" :class="acc.enabled ? 'green' : 'red'">
                {{ acc.enabled ? '启用' : '停用' }}
              </span>
              <div v-if="acc.lastError" style="font-size: 11px; color: var(--red); max-width: 200px; margin-top: 3px">
                {{ acc.lastError.slice(0, 60) }}
              </div>
            </td>
            <td>
              <div class="row">
                <button class="btn sm" @click="toggleEnabled(acc)">
                  {{ acc.enabled ? '停用' : '启用' }}
                </button>
                <button class="btn sm danger" @click="deleteAccount(acc)">删除</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Remote Headless Linux Login Modal -->
    <div v-if="showRemoteLogin" class="modal-mask" @click.self="closeRemoteLogin">
      <div class="modal-box">
        <h3 style="margin-bottom: 6px">🌐 {{ channelMeta.name }} — Linux 服务器远程登录</h3>
        <p style="font-size: 12px; color: var(--muted); margin-bottom: 14px">
          第 0 步先选定代理出口：整个登录发起、轮询与换证流程 100% 经由该代理出网，绝不暴露 Linux 服务器真实 IP
        </p>

        <div class="field">
          <label>1. 登录方式</label>
          <select v-model="loginForm.mode" class="select">
            <option v-for="m in channelMeta.loginModes" :key="m.id" :value="m.id">
              {{ m.label }}
            </option>
          </select>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>2. 登录及后续全链路绑定代理（前置强绑）</label>
            <select
              class="select"
              :value="loginForm.proxyMode === 'bound' ? loginForm.proxyId : '__direct__'"
              @change="(e: any) => {
                if (e.target.value === '__direct__') { loginForm.proxyMode = 'direct'; loginForm.proxyId = ''; }
                else { loginForm.proxyMode = 'bound'; loginForm.proxyId = e.target.value; }
              }"
            >
              <option value="__direct__">⚡ 直连 (无代理)</option>
              <option v-for="px in proxies" :key="px.id" :value="px.id">
                🛡️ [{{ px.protocol }}] {{ px.label }} ({{ px.host }}:{{ px.port }})
              </option>
            </select>
          </div>
          <div class="field">
            <label>3. 账号备注名 (可选)</label>
            <input v-model="loginForm.accountName" class="input" placeholder="留空自动生成" />
          </div>
        </div>

        <div v-if="loginForm.mode === 'phone'" class="grid-2">
          <div class="field">
            <label>手机号 (后端 AES-128-CFB 加密)</label>
            <input v-model="loginForm.phone" class="input" placeholder="138..." />
          </div>
          <div class="field">
            <label>登录密码</label>
            <input v-model="loginForm.password" type="password" class="input" placeholder="输入密码" />
          </div>
        </div>

        <div v-if="loginForm.mode === 'token'" class="field">
          <label>令牌 (ms- / accessToken)</label>
          <input v-model="loginForm.accessToken" type="password" class="input mono" placeholder="粘贴令牌走代理探活入库" />
        </div>

        <div v-if="!activeLoginSession" class="row" style="justify-content: flex-end; margin-top: 12px">
          <button class="btn" @click="showRemoteLogin = false">取消</button>
          <button class="btn primary" :disabled="loginBusy" @click="startRemoteLogin">
            {{ loginBusy ? '正在通过代理发起...' : '开始远程登录' }}
          </button>
        </div>

        <div v-else style="margin-top: 14px; padding: 12px; background: var(--bg); border-radius: 8px; border: 1px solid var(--border)">
          <div style="font-size: 13px; color: #60a5fa; margin-bottom: 8px">
            {{ activeLoginSession.hint }}
          </div>
          <div v-if="activeLoginSession.authUrl" class="field">
            <label>官方授权链接（请在本地电脑浏览器点开登录）</label>
            <div class="row">
              <a :href="activeLoginSession.authUrl" target="_blank" class="btn primary sm">🔗 打开官方登录页</a>
              <input :value="activeLoginSession.authUrl" readonly class="input mono" style="flex: 1" />
            </div>
          </div>

          <div v-if="activeLoginSession.mode === 'paste_callback'" class="field" style="margin-top: 12px">
            <label>粘贴本地浏览器跳转后的完整回调网址 (http://127.0.0.1:... 或 office-raccoon://...)</label>
            <input
              v-model="pastedCallbackUrl"
              class="input mono"
              placeholder="把浏览器地址栏里的整串回调 URL 粘到这里"
            />
            <div class="row" style="justify-content: flex-end; margin-top: 10px">
              <button class="btn" @click="showRemoteLogin = false">关闭</button>
              <button class="btn success" :disabled="loginBusy" @click="submitPastedCallback">
                {{ loginBusy ? '走代理换证中...' : '提交回调并完成登录' }}
              </button>
            </div>
          </div>

          <div v-else class="row" style="justify-content: space-between; margin-top: 10px">
            <span class="pill amber">状态: {{ activeLoginSession.status }}（自动轮询中…）</span>
            <button class="btn sm" @click="closeRemoteLogin">取消</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Manual Credential Modal -->
    <div v-if="showManualAdd" class="modal-mask" @click.self="showManualAdd = false">
      <div class="modal-box">
        <h3 style="margin-bottom: 12px">手动录入 {{ channelMeta.name }} 账号凭证</h3>
        <div class="grid-2">
          <div class="field">
            <label>账号名称</label>
            <input v-model="manualForm.name" class="input" placeholder="如 wb-cn-主号" />
          </div>
          <div class="field">
            <label>最大并发流数 (maxConcurrency)</label>
            <input v-model.number="manualForm.maxConcurrency" type="number" min="1" class="input" />
          </div>
        </div>
        <div class="field">
          <label>绑定代理节点（对话/签到/活动全链路强制生效）</label>
          <select
            class="select"
            :value="manualForm.proxyMode === 'bound' ? manualForm.proxyId : '__direct__'"
            @change="(e: any) => {
              if (e.target.value === '__direct__') { manualForm.proxyMode = 'direct'; manualForm.proxyId = ''; }
              else { manualForm.proxyMode = 'bound'; manualForm.proxyId = e.target.value; }
            }"
          >
            <option value="__direct__">⚡ 直连</option>
            <option v-for="px in proxies" :key="px.id" :value="px.id">
              🛡️ [{{ px.protocol }}] {{ px.label }} ({{ px.host }}:{{ px.port }})
            </option>
          </select>
        </div>
        <div v-for="f in channelMeta.authFields" :key="f.key" class="field">
          <label>{{ f.label }}</label>
          <select v-if="f.type === 'select'" v-model="manualForm.credentials[f.key]" class="select">
            <option v-for="opt in f.options" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
          <input
            v-else
            v-model="manualForm.credentials[f.key]"
            :type="f.type === 'password' ? 'password' : 'text'"
            class="input mono"
            :placeholder="f.placeholder || ''"
          />
        </div>
        <div class="row" style="justify-content: flex-end; margin-top: 12px">
          <button class="btn" @click="showManualAdd = false">取消</button>
          <button class="btn primary" @click="createManualAccount">保存账号</button>
        </div>
      </div>
    </div>

    <!-- Legacy Filtered Import Modal -->
    <div v-if="showImportModal" class="modal-mask" @click.self="showImportModal = false">
      <div class="modal-box">
        <h3 style="margin-bottom: 8px">从旧版 Agent2API / Omni 导入（仅限 {{ channelMeta.name }}）</h3>
        <p style="font-size: 12px; color: var(--muted); margin-bottom: 10px">
          粘贴旧版 accounts.json 内容，系统会自动过滤，**只导入属于 {{ channelMeta.name }} 的账号**，绝不混入别家账号。
        </p>
        <textarea v-model="importJsonText" rows="8" class="textarea mono" placeholder='[{"name":"...","provider":"..."}]'></textarea>
        <div class="row" style="justify-content: flex-end; margin-top: 12px">
          <button class="btn" @click="showImportModal = false">取消</button>
          <button class="btn primary" @click="importLegacyJson">开始过滤导入</button>
        </div>
      </div>
    </div>
  </div>
</template>
