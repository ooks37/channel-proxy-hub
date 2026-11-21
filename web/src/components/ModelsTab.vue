<script setup lang="ts">
import { ref } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channelMeta: any; models: any[] }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const newModel = ref({ modelId: '', upstreamId: '', displayName: '', aliases: '' });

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
</script>

<template>
  <div class="card">
    <div class="card-header">
      <div class="card-title">🤖 {{ channelMeta.name }} 专属模型目录</div>
      <div class="row">
        <input v-model="newModel.modelId" class="input mono" style="width: 170px" placeholder="对外模型 ID" />
        <input v-model="newModel.upstreamId" class="input mono" style="width: 190px" placeholder="上游真实模型 ID" />
        <input v-model="newModel.aliases" class="input mono" style="width: 170px" placeholder="别名 (逗号分隔)" />
        <button class="btn primary sm" @click="addModel">+ 添加</button>
      </div>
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
                <button class="btn sm" @click="toggleModel(m)">{{ m.enabled ? '禁用' : '启用' }}</button>
                <button class="btn sm danger" @click="deleteModel(m)">删</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
