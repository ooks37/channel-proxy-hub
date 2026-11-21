<script setup lang="ts">
import { ref } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channelMeta: any; models: any[]; channelApiKey: string }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const newModel = ref({ modelId: '', upstreamId: '', displayName: '', aliases: '' });
const testingModel = ref('');
const testPrompt = ref('你好，请用一句话回复你是什么模型');
const testOutput = ref<{
  model: string;
  ok: boolean;
  latencyMs: number;
  account: string;
  sticky: string;
  content: string;
} | null>(null);

async function addModel() {
  if (!newModel.value.modelId.trim()) return;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/models`, {
      method: 'POST',
      body: JSON.stringify({
        modelId: newModel.value.modelId.trim(),
        upstreamId: newModel.value.upstreamId.trim() || newModel.value.modelId.trim(),
        displayName: newModel.value.displayName.trim() || newModel.value.modelId.trim(),
        aliases: newModel.value.aliases.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        enabled: true,
      }),
    });
    newModel.value = { modelId: '', upstreamId: '', displayName: '', aliases: '' };
    emit('notify', '模型已保存到本专区');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function toggleModel(m: any) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/models`, {
      method: 'POST',
      body: JSON.stringify({ ...m, enabled: !m.enabled }),
    });
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function deleteModel(m: any) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/models/${encodeURIComponent(m.modelId)}`, {
      method: 'DELETE',
    });
    emit('notify', '模型已删除');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function testModelLive(m: any) {
  testingModel.value = m.modelId;
  testOutput.value = null;
  const start = Date.now();
  try {
    const res = await fetch(`/${props.channelMeta.id}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${props.channelApiKey}`,
      },
      body: JSON.stringify({
        model: m.modelId,
        stream: false,
        messages: [{ role: 'user', content: testPrompt.value || 'ping' }],
      }),
    });
    const latencyMs = Date.now() - start;
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text
    }
    const content =
      parsed?.choices?.[0]?.message?.content ??
      parsed?.content?.[0]?.text ??
      parsed?.error?.message ??
      text.slice(0, 400);

    testOutput.value = {
      model: m.modelId,
      ok: res.ok,
      latencyMs,
      account: res.headers.get('X-CPH-Account') || '—',
      sticky: res.headers.get('X-CPH-Sticky') || '—',
      content: String(content),
    };
  } catch (err: any) {
    testOutput.value = {
      model: m.modelId,
      ok: false,
      latencyMs: Date.now() - start,
      account: '—',
      sticky: '—',
      content: err.message,
    };
  } finally {
    testingModel.value = '';
  }
}
</script>

<template>
  <div>
    <div class="card">
      <div class="card-header">
        <div class="card-title">🤖 {{ channelMeta.name }} 专属模型目录与实测沙箱</div>
        <div class="row">
          <input v-model="newModel.modelId" class="input mono" style="width: 170px" placeholder="对外模型 ID" />
          <input v-model="newModel.upstreamId" class="input mono" style="width: 190px" placeholder="上游真实模型 ID" />
          <input v-model="newModel.aliases" class="input mono" style="width: 170px" placeholder="别名 (逗号分隔)" />
          <button class="btn primary sm" @click="addModel">+ 添加</button>
        </div>
      </div>

      <div class="row" style="margin-bottom: 12px; background: var(--bg); padding: 9px 12px; border-radius: 8px; border: 1px solid var(--border)">
        <span style="font-size: 12px; color: var(--muted)">⚡ 实测提示词：</span>
        <input v-model="testPrompt" class="input" style="flex: 1; padding: 5px 9px" />
      </div>

      <div v-if="testOutput" class="card" style="background: var(--bg); margin-bottom: 14px; border-color: var(--border-strong)">
        <div class="row" style="justify-content: space-between; margin-bottom: 8px">
          <div class="row">
            <span class="pill" :class="testOutput.ok ? 'green' : 'red'">{{ testOutput.ok ? '实测通过' : '实测失败' }}</span>
            <strong class="mono">{{ testOutput.model }}</strong>
            <span class="pill blue">命中账号: {{ testOutput.account }}</span>
            <span class="pill amber">粘性: {{ testOutput.sticky }}</span>
            <span class="pill">{{ testOutput.latencyMs }}ms</span>
          </div>
          <button class="btn ghost sm" @click="testOutput = null">关闭</button>
        </div>
        <div class="code-block">{{ testOutput.content }}</div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>模型 ID</th>
              <th>上游真实模型名</th>
              <th>别名</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in models" :key="m.modelId">
              <td class="mono" style="font-weight: 600">{{ m.modelId }}</td>
              <td class="mono" style="color: #34d399">{{ m.upstreamId }}</td>
              <td class="mono" style="color: var(--muted)">{{ (m.aliases || []).join(', ') || '—' }}</td>
              <td>
                <span class="pill" :class="m.enabled ? 'green' : 'red'">{{ m.enabled ? '启用' : '关闭' }}</span>
              </td>
              <td>
                <div class="row">
                  <button
                    class="btn success sm"
                    :disabled="!m.enabled || testingModel !== ''"
                    @click="testModelLive(m)"
                  >
                    {{ testingModel === m.modelId ? '请求中...' : '⚡ 实测' }}
                  </button>
                  <button class="btn sm" @click="toggleModel(m)">{{ m.enabled ? '禁用' : '启用' }}</button>
                  <button class="btn sm danger" @click="deleteModel(m)">删</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
