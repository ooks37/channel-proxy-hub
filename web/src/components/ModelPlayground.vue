<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import Icon from './Icon.vue';
import { checkAdminSession } from '../../overlays/cph-session.js';

const props = defineProps<{
  modelId: string;
  selectedModel?: any;
  channelId?: string;
  accounts?: any[];
  modelOptions?: Array<{ id: string; label?: string }>;
}>();

const emit = defineEmits<{
  (e: 'update:modelId', val: string): void;
  (e: 'tested', info: { modelId: string; ok: boolean; latencyMs: number; status: number }): void;
}>();

interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  imageUrls?: string[];
  reasoning?: string;
  isError?: boolean;
  hint?: string;
  meta?: {
    status: number;
    ttftMs: number | null;
    latencyMs: number;
    tokPerSec: number | null;
    channel: string;
    account: string;
    proxy: string;
    sticky: string;
    upstreamModel: string;
    attempts: number;
    inputTokens: number;
    outputTokens: number;
  };
}

const activeModel = ref(props.modelId);
watch(
  () => props.modelId,
  (v) => {
    if (v) activeModel.value = v;
    if (v && v.toLowerCase().includes('image')) {
      protocol.value = 'images';
    }
  }
);

const protocol = ref<'openai' | 'anthropic' | 'responses' | 'images'>('openai');
const useStream = ref(true);
const pinnedAccountId = ref('');
const reasoningEffort = ref('');
const showSystemPrompt = ref(false);

const playgroundReasoningOptions = computed(() => {
  const caps = props.selectedModel?.capabilities || {};
  const modelDefault = caps.reasoningEffort || caps.defaultEffort || '';
  const opts: Array<{ value: string; label: string }> = [
    { value: '', label: modelDefault ? `思考: 默认(${modelDefault})` : '思考: 跟随模型' },
  ];
  const seen = new Set<string>(['']);
  const canDisable = caps.canDisableThinking !== false;
  if (canDisable) {
    opts.push({ value: 'none', label: '关闭思考 (off)' });
    seen.add('none');
  }
  const efforts: string[] =
    Array.isArray(caps.reasoningEfforts) && caps.reasoningEfforts.length > 0
      ? caps.reasoningEfforts.map(String)
      : ['low', 'medium', 'high', 'xhigh', 'max'];
  const labelMap: Record<string, string> = {
    low: '思考: 低 (low)',
    medium: '思考: 中 (medium)',
    high: '思考: 高 (high)',
    xhigh: '思考: 极高 (xhigh)',
    max: '思考: 最高 (max)',
  };
  for (const e of efforts) {
    const k = e.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    opts.push({ value: k, label: labelMap[k] || `思考: ${k}` });
  }
  return opts;
});

watch(
  () => props.modelId,
  () => {
    reasoningEffort.value = '';
  }
);
const systemPrompt = ref('');
const inputText = ref('');
const messages = ref<ChatItem[]>([]);
const running = ref(false);
const elapsedSec = ref(0);
const msgContainer = ref<HTMLElement | null>(null);

let abortCtrl: AbortController | null = null;
let elapsedTimer: ReturnType<typeof setInterval> | null = null;

const quickPresets = [
  { label: '连通性探测', text: '你好，请用一句话简短回复你当前是什么模型。' },
  { label: '代码能力', text: '用 TypeScript 写一个防抖函数 debounce，不超过 15 行。' },
  { label: '逻辑推理', text: '有 3 个开关对应 3 盏灯泡，只能进房间看一次，怎么区分？简答。' },
  { label: 'JSON 结构化', text: '返回合法 JSON：{"ok": true, "greeting": "hello", "items": [1,2,3]}，不要其他文字。' },
];

const canSend = computed(() => !running.value && Boolean(activeModel.value.trim()) && Boolean(inputText.value.trim()));

function stopTimers() {
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function stopGeneration() {
  abortCtrl?.abort();
  abortCtrl = null;
  stopTimers();
  running.value = false;
}

onUnmounted(stopGeneration);

function clearChat() {
  if (running.value) stopGeneration();
  messages.value = [];
}

function buildHintForStatus(status: number, errText: string): string {
  const low = errText.toLowerCase();
  if (low.includes('proxy') || low.includes('socks') || low.includes('fail-closed')) {
    return '排障建议：账号绑定的代理节点连接失败（Fail-Closed 已阻断防漏 IP），请前往「代理池」测速检查节点。';
  }
  if (status === 401 || status === 403) {
    return '排障建议：上游凭证可能已过期或被风控，请在「账号与代理」重新登录或刷新凭证。';
  }
  if (status === 404) {
    return '排障建议：上游未识别该模型名，请核对左侧「上游真实模型 ID」是否正确。';
  }
  if (status === 429) {
    return '排障建议：当前账号达到并发上限或触发上游限流冷却，可稍后再试或切换其他账号。';
  }
  if (status >= 500) {
    return '排障建议：上游服务暂时波动或代理超时，请稍后重试或切换代理出口。';
  }
  return '';
}

function computeGuardedTokPerSec(outputTokens: number, latencyMs: number, ttftMs: number | null): number | null {
  if (outputTokens <= 0 || ttftMs == null) return null;
  const streamWindowMs = latencyMs - ttftMs;
  if (streamWindowMs < 500 || streamWindowMs < latencyMs * 0.5) return null;
  return Math.round((outputTokens / (streamWindowMs / 1000)) * 10) / 10;
}

async function scrollBottom() {
  await nextTick();
  if (msgContainer.value) {
    msgContainer.value.scrollTop = msgContainer.value.scrollHeight;
  }
}

async function sendMessage(presetText?: string) {
  const prompt = (presetText ?? inputText.value).trim();
  if (!prompt || !activeModel.value.trim() || running.value) return;
  if (!presetText) inputText.value = '';

  const userItem: ChatItem = { id: `u-${Date.now()}`, role: 'user', content: prompt };
  const assistantItem: ChatItem = {
    id: `a-${Date.now()}`,
    role: 'assistant',
    content: '',
    reasoning: '',
  };
  messages.value.push(userItem, assistantItem);
  await scrollBottom();

  const historyMsgs: Array<{ role: string; content: string }> = [];
  if (systemPrompt.value.trim()) {
    historyMsgs.push({ role: 'system', content: systemPrompt.value.trim() });
  }
  for (const m of messages.value) {
    if (m.id === assistantItem.id || m.isError || !m.content) continue;
    historyMsgs.push({ role: m.role, content: m.content });
  }

  running.value = true;
  elapsedSec.value = 0;
  const startMs = Date.now();
  elapsedTimer = setInterval(() => {
    elapsedSec.value = Math.round(((Date.now() - startMs) / 1000) * 10) / 10;
  }, 100);

  abortCtrl = new AbortController();
  let ttftMs: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    const adminToken = localStorage.getItem('cph_admin_token');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;

    const payload: Record<string, unknown> = {
      model: activeModel.value.trim(),
      stream: useStream.value,
      protocol: protocol.value,
      messages: historyMsgs,
    };
    if (props.channelId) payload.channelId = props.channelId;
    if (pinnedAccountId.value) payload.accountId = pinnedAccountId.value;
    if (protocol.value === 'images') {
      payload.prompt = prompt;
      payload.stream = false;
      delete payload.messages;
    } else if (protocol.value === 'anthropic') {
      if (systemPrompt.value.trim()) {
        payload.system = systemPrompt.value.trim();
        payload.messages = historyMsgs.filter((m) => m.role !== 'system');
      }
      if (reasoningEffort.value === 'none') {
        payload.thinking = { type: 'disabled' };
      } else if (reasoningEffort.value) {
        const budgetMap: Record<string, number> = { low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768 };
        payload.thinking = { type: 'enabled', budget_tokens: budgetMap[reasoningEffort.value] ?? 8192 };
      }
    } else if (protocol.value === 'responses') {
      if (systemPrompt.value.trim()) payload.instructions = systemPrompt.value.trim();
      if (reasoningEffort.value) payload.reasoning = { effort: reasoningEffort.value };
      payload.input = historyMsgs
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          type: 'message',
          role: m.role,
          content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }],
        }));
      delete payload.messages;
    } else if (reasoningEffort.value) {
      payload.reasoning_effort = reasoningEffort.value;
    }

    const res = await fetch('/api/test-model', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: abortCtrl.signal,
    });

    const decodeHdr = (k: string) => {
      const v = res.headers.get(k);
      if (!v) return '—';
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    };
    const ch = decodeHdr('X-CPH-Channel');
    const acc = decodeHdr('X-CPH-Account');
    const px = decodeHdr('X-CPH-Proxy');
    const sticky = res.headers.get('X-CPH-Sticky') || '—';
    const upstreamModel = res.headers.get('X-CPH-Upstream-Model') || activeModel.value;
    const attempts = Number(res.headers.get('X-CPH-Attempts') || 1);

    if (!res.ok) {
      if (res.status === 401) await checkAdminSession(adminToken);
      const errRaw = await res.text();
      let errMsg = errRaw;
      try {
        const j = JSON.parse(errRaw);
        errMsg = j?.error?.message || j?.error || errRaw;
      } catch {
        // plain text
      }
      const latencyMs = Date.now() - startMs;
      assistantItem.isError = true;
      assistantItem.content = `HTTP ${res.status} — ${String(errMsg).slice(0, 600)}`;
      assistantItem.hint = buildHintForStatus(res.status, String(errMsg));
      assistantItem.meta = {
        status: res.status,
        ttftMs: null,
        latencyMs,
        tokPerSec: null,
        channel: ch,
        account: acc,
        proxy: px,
        sticky,
        upstreamModel,
        attempts,
        inputTokens: 0,
        outputTokens: 0,
      };
      emit('tested', { modelId: activeModel.value, ok: false, latencyMs, status: res.status });
      return;
    }

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (useStream.value && ct.includes('text/event-stream') && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const obj = JSON.parse(dataStr);
            const delta = obj?.choices?.[0]?.delta;
            const reasoningDelta =
              delta?.reasoning_content ??
              delta?.reasoning ??
              obj?.delta?.thinking ??
              (obj?.type === 'response.reasoning_summary_text.delta' ? obj?.delta : '') ??
              '';
            const textDelta =
              delta?.content ??
              obj?.delta?.text ??
              (obj?.type === 'response.output_text.delta' ? obj?.delta : '') ??
              obj?.choices?.[0]?.message?.content ??
              '';
            if ((textDelta || reasoningDelta) && ttftMs === null) {
              ttftMs = Date.now() - startMs;
            }
            if (reasoningDelta) assistantItem.reasoning = (assistantItem.reasoning || '') + String(reasoningDelta);
            if (textDelta) assistantItem.content += String(textDelta);
            const u = obj?.usage || obj?.message?.usage || obj?.response?.usage;
            if (u) {
              if (u.prompt_tokens || u.input_tokens) inputTokens = Number(u.prompt_tokens ?? u.input_tokens);
              if (u.completion_tokens || u.output_tokens) outputTokens = Number(u.completion_tokens ?? u.output_tokens);
            }
          } catch {
            // ignore non-JSON chunk
          }
        }
        await scrollBottom();
      }
      if (!assistantItem.content && !assistantItem.reasoning) {
        assistantItem.content = '（上游返回空流，未包含文本内容）';
      }
    } else {
      const text = await res.text();
      ttftMs = Date.now() - startMs;
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed?.data) && parsed.data.some((d: any) => d?.url || d?.b64_json)) {
          assistantItem.imageUrls = parsed.data
            .map((d: any) => (d.url ? String(d.url) : d.b64_json ? `data:image/png;base64,${d.b64_json}` : ''))
            .filter(Boolean);
          assistantItem.content = `已生成 ${assistantItem.imageUrls.length} 张图片`;
        } else {
          assistantItem.content = String(
            parsed?.choices?.[0]?.message?.content ??
              parsed?.output_text ??
              parsed?.output?.find((o: any) => o.type === 'message')?.content?.[0]?.text ??
              parsed?.content?.find((b: any) => b.type === 'text')?.text ??
              parsed?.content?.[0]?.text ??
              text.slice(0, 800)
          );
        }
        const r = parsed?.choices?.[0]?.message?.reasoning_content;
        if (r) assistantItem.reasoning = String(r);
        const u = parsed?.usage;
        if (u) {
          inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
          outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0);
        }
      } catch {
        assistantItem.content = text.slice(0, 800);
      }
    }

    const latencyMs = Date.now() - startMs;
    assistantItem.meta = {
      status: res.status,
      ttftMs,
      latencyMs,
      tokPerSec: computeGuardedTokPerSec(outputTokens, latencyMs, ttftMs),
      channel: ch,
      account: acc,
      proxy: px,
      sticky,
      upstreamModel,
      attempts,
      inputTokens,
      outputTokens,
    };
    emit('tested', { modelId: activeModel.value, ok: true, latencyMs, status: res.status });
  } catch (err: any) {
    const latencyMs = Date.now() - startMs;
    if (err?.name === 'AbortError') {
      assistantItem.content = (assistantItem.content || '') + '\n[已手动中止生成]';
    } else {
      assistantItem.isError = true;
      assistantItem.content = `请求异常：${err?.message || String(err)}`;
      assistantItem.hint = buildHintForStatus(502, String(err?.message || ''));
    }
    emit('tested', { modelId: activeModel.value, ok: false, latencyMs, status: 0 });
  } finally {
    stopTimers();
    abortCtrl = null;
    running.value = false;
    await scrollBottom();
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void sendMessage();
  }
}
</script>

<template>
  <section class="panel pg-wrap" style="margin-bottom: 0">
    <!-- Playground Top Control Header -->
    <div class="panel-header" style="padding: 12px 16px">
      <div class="row" style="gap: 8px; flex: 1; min-width: 0">
        <span class="pill blue mono" style="max-width: 240px; overflow: hidden; text-overflow: ellipsis">
          {{ activeModel || '请先在左侧选择模型' }}
        </span>
        <select
          v-if="modelOptions && modelOptions.length"
          :value="activeModel"
          class="select mono"
          style="width: 230px; padding: 4px 8px; font-size: 12px"
          @change="(e: any) => { activeModel = e.target.value; emit('update:modelId', e.target.value); }"
        >
          <option v-for="m in modelOptions" :key="m.id" :value="m.id">
            {{ m.label || m.id }}
          </option>
        </select>

        <select
          v-if="accounts && accounts.length"
          v-model="pinnedAccountId"
          class="select"
          style="width: 175px; padding: 4px 8px; font-size: 12px"
          title="可指定测试某个账号，默认按 FEFO 自动调度"
        >
          <option value="">自动调度 (FEFO)</option>
          <option v-for="a in accounts" :key="a.id" :value="a.id">
            指定：{{ a.name }}
          </option>
        </select>
      </div>

      <div class="row" style="gap: 6px">
        <div class="segmented" style="padding: 2px">
          <button
            type="button"
            class="seg-btn"
            style="padding: 2px 8px; font-size: 11px"
            :class="{ active: protocol === 'openai' }"
            @click="protocol = 'openai'"
          >
            OpenAI
          </button>
          <button
            type="button"
            class="seg-btn"
            style="padding: 2px 8px; font-size: 11px"
            :class="{ active: protocol === 'anthropic' }"
            @click="protocol = 'anthropic'"
          >
            Anthropic
          </button>
          <button
            type="button"
            class="seg-btn"
            style="padding: 2px 8px; font-size: 11px"
            :class="{ active: protocol === 'responses' }"
            @click="protocol = 'responses'"
          >
            Responses
          </button>
          <button
            type="button"
            class="seg-btn"
            style="padding: 2px 8px; font-size: 11px"
            :class="{ active: protocol === 'images' }"
            @click="protocol = 'images'"
          >
            生图
          </button>
        </div>

        <select
          v-if="protocol !== 'images'"
          v-model="reasoningEffort"
          class="select"
          style="width: auto; max-width: 145px; padding: 4px 8px; font-size: 11px"
          title="临时调整本次实测的深度思考档位"
        >
          <option v-for="opt in playgroundReasoningOptions" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>

        <label class="row" style="font-size: 12px; color: var(--muted); cursor: pointer; gap: 4px">
          <input v-model="useStream" type="checkbox" />
          <span>流式</span>
        </label>

        <button class="btn ghost sm" @click="showSystemPrompt = !showSystemPrompt">
          System
        </button>
        <button class="btn ghost sm" :disabled="!messages.length" @click="clearChat">
          清空
        </button>
      </div>
    </div>

    <div
      v-if="showSystemPrompt"
      style="padding: 10px 16px; background: var(--surface-subtle); border-bottom: 1px solid var(--border-subtle)"
    >
      <input
        v-model="systemPrompt"
        class="input"
        style="font-size: 12px; padding: 6px 10px"
        placeholder="可选 System Prompt，如：你是一位严谨的代码审计专家，请用简洁中文回答。"
      />
    </div>

    <!-- Conversation Stream Area -->
    <div ref="msgContainer" class="pg-messages">
      <div v-if="!messages.length" class="empty-state" style="margin: auto 0; padding: 30px 16px">
        <div class="empty-icon"><Icon name="zap" :size="20" /></div>
        <div class="empty-title">真实全链路实测台（走完整 1:1 伪装与绑定代理）</div>
        <div class="empty-desc">
          实测走真实生产转发链路（含 Token 刷新与 socks5h 代理），支持流式输出、随时中止与禁用前预检，且不计入正式账单报表。
        </div>
        <div class="pg-presets" style="justify-content: center; margin-top: 8px">
          <button
            v-for="p in quickPresets"
            :key="p.label"
            type="button"
            class="preset-chip"
            :disabled="!activeModel || running"
            @click="sendMessage(p.text)"
          >
            {{ p.label }}
          </button>
        </div>
      </div>

      <div
        v-for="msg in messages"
        :key="msg.id"
        class="pg-msg"
        :class="[msg.role, { 'is-error': msg.isError }]"
      >
        <div class="pg-bubble">
          <details v-if="msg.reasoning" class="pg-thinking">
            <summary>思考过程 ({{ msg.reasoning.length }} 字)</summary>
            <div style="margin-top: 6px; white-space: pre-wrap">{{ msg.reasoning }}</div>
          </details>
          <span v-if="msg.content">{{ msg.content }}</span>
          <div v-if="msg.imageUrls?.length" class="row" style="margin-top: 8px; gap: 10px; flex-wrap: wrap">
            <a v-for="(imgUrl, i) in msg.imageUrls" :key="i" :href="imgUrl" target="_blank">
              <img :src="imgUrl" alt="Generated image" style="max-width: 260px; border-radius: 8px; border: 1px solid var(--border)" />
            </a>
          </div>
          <span v-else-if="running && msg.role === 'assistant'" class="text-muted tabular">
            正在通过代理等待首字响应... ({{ elapsedSec.toFixed(1) }}s)
          </span>
          <div v-if="msg.hint" class="pg-hint">{{ msg.hint }}</div>
        </div>

        <div v-if="msg.meta" class="pg-telemetry tabular">
          <span class="pill" :class="msg.meta.status >= 200 && msg.meta.status < 300 ? 'green' : 'red'">
            {{ msg.meta.status }}
          </span>
          <span v-if="msg.meta.ttftMs != null" class="pill">TTFT {{ msg.meta.ttftMs }}ms</span>
          <span class="pill">总耗时 {{ msg.meta.latencyMs }}ms</span>
          <span v-if="msg.meta.tokPerSec != null" class="pill blue">{{ msg.meta.tokPerSec }} tok/s</span>
          <span class="pill">渠道 {{ msg.meta.channel }}</span>
          <span class="pill">账号 {{ msg.meta.account }}</span>
          <span class="pill">出口 {{ msg.meta.proxy }}</span>
          <span v-if="msg.meta.inputTokens || msg.meta.outputTokens" class="pill">
            Tokens {{ msg.meta.inputTokens }}/{{ msg.meta.outputTokens }}
          </span>
          <span v-if="msg.meta.attempts > 1" class="pill amber">重试 {{ msg.meta.attempts }} 次</span>
        </div>
      </div>
    </div>

    <!-- Composer -->
    <div class="pg-composer">
      <div v-if="messages.length" class="pg-presets">
        <span style="font-size: 11px; color: var(--muted)">快捷测试：</span>
        <button
          v-for="p in quickPresets"
          :key="p.label"
          type="button"
          class="preset-chip"
          :disabled="!activeModel || running"
          @click="sendMessage(p.text)"
        >
          {{ p.label }}
        </button>
      </div>
      <div class="row" style="align-items: flex-end; flex-wrap: nowrap; gap: 8px">
        <textarea
          v-model="inputText"
          rows="2"
          class="textarea"
          style="resize: none; flex: 1; padding: 8px 11px"
          placeholder="输入测试消息，Enter 发送，Shift+Enter 换行..."
          @keydown="onKeydown"
        ></textarea>
        <button v-if="running" type="button" class="btn danger" style="height: 44px" @click="stopGeneration">
          停止 ({{ elapsedSec.toFixed(1) }}s)
        </button>
        <button v-else type="button" class="btn primary" style="height: 44px" :disabled="!canSend" @click="sendMessage()">
          <Icon name="play" :size="13" />
          发送实测
        </button>
      </div>
    </div>
  </section>
</template>
