<script setup lang="ts">
import { ref } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channelMeta: any; proxies: any[] }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const singleUrl = ref('');
const singleLabel = ref('');
const batchText = ref('');
const testingId = ref('');

async function addSingle() {
  if (!singleUrl.value.trim()) return;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/proxies`, {
      method: 'POST',
      body: JSON.stringify({ url: singleUrl.value.trim(), label: singleLabel.value.trim() }),
    });
    singleUrl.value = '';
    singleLabel.value = '';
    emit('notify', '代理节点已加入本专区代理库');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function addBatch() {
  if (!batchText.value.trim()) return;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/proxies`, {
      method: 'POST',
      body: JSON.stringify({ batchText: batchText.value }),
    });
    batchText.value = '';
    emit('notify', `批量导入 ${res.count} 条代理节点`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function testProxy(px: any) {
  testingId.value = px.id;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/proxies/${px.id}/test`, {
      method: 'POST',
      body: '{}',
    });
    emit('notify', `连通通过！出口 IP: ${res.exitIp || '未知'} (${res.latencyMs}ms · ${res.protocol})`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', `节点不通: ${err.message}`);
  } finally {
    testingId.value = '';
  }
}

async function delProxy(px: any) {
  if (!confirm(`删除代理 ${px.label}？（注意：已绑定此代理的账号会触发 Fail-Closed 熔断，不会泄露本机 IP）`)) return;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/proxies/${px.id}`, { method: 'DELETE' });
    emit('notify', '代理节点已删除');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}
</script>

<template>
  <div>
    <div class="grid-2">
      <div class="card">
        <div class="card-title" style="margin-bottom: 10px">添加单个代理节点（原生支持 socks5h:// 远端 DNS）</div>
        <div class="field">
          <label>节点备注名</label>
          <input v-model="singleLabel" class="input" placeholder="如 住宅IP-01" />
        </div>
        <div class="field">
          <label>代理地址（强烈推荐 socks5h://user:pass@host:port 防 DNS 泄露）</label>
          <input v-model="singleUrl" class="input mono" placeholder="socks5h://user:pass@1.2.3.4:1080" />
        </div>
        <button class="btn primary" @click="addSingle">+ 添加节点</button>
      </div>

      <div class="card">
        <div class="card-title" style="margin-bottom: 10px">批量导入代理节点（每行一条：地址 [可选备注]）</div>
        <textarea
          v-model="batchText"
          rows="4"
          class="textarea mono"
          placeholder="socks5h://u1:p1@1.1.1.1:1080 HK-ISP-1&#10;http://u2:p2@2.2.2.2:8080 US-ISP-2"
        ></textarea>
        <button class="btn success" style="margin-top: 10px" @click="addBatch">批量入库</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title" style="margin-bottom: 12px">{{ channelMeta.name }} 代理节点库 ({{ proxies.length }})</div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>备注 / 协议</th>
              <th>代理主机:端口</th>
              <th>最近测速出口 IP / 延迟</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="proxies.length === 0">
              <td colspan="4" style="text-align: center; color: var(--muted); padding: 20px">暂无代理节点</td>
            </tr>
            <tr v-for="px in proxies" :key="px.id">
              <td>
                <strong>{{ px.label }}</strong>
                <span class="pill" :class="px.protocol === 'socks5h' ? 'green' : 'blue'" style="margin-left: 6px">
                  {{ px.protocol }}
                </span>
              </td>
              <td class="mono">{{ px.host }}:{{ px.port }}</td>
              <td>
                <span v-if="px.exitIp" class="mono" style="color: #34d399">
                  {{ px.exitIp }} ({{ px.latencyMs }}ms)
                </span>
                <span v-else style="color: var(--muted)">未测速</span>
              </td>
              <td>
                <div class="row">
                  <button class="btn sm" :disabled="testingId === px.id" @click="testProxy(px)">
                    {{ testingId === px.id ? '探测中...' : '测出口 IP' }}
                  </button>
                  <button class="btn sm danger" @click="delProxy(px)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
