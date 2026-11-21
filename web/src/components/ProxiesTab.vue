<script setup lang="ts">
import { ref } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';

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
    <div class="grid-2" style="margin-bottom: 16px">
      <section class="panel" style="margin-bottom: 0">
        <div class="panel-header">
          <div>
            <div class="panel-title">添加单个代理节点</div>
            <div class="panel-subtitle">原生支持 socks5h:// 远端 DNS 解析，防止本地 DNS 泄漏</div>
          </div>
        </div>
        <div class="panel-body">
          <div class="field">
            <label>节点备注名</label>
            <input v-model="singleLabel" class="input" placeholder="如 住宅IP-01" />
          </div>
          <div class="field">
            <label>代理地址（推荐 socks5h://user:pass@host:port）</label>
            <input v-model="singleUrl" class="input mono" placeholder="socks5h://user:pass@1.2.3.4:1080" />
          </div>
          <button class="btn primary sm" @click="addSingle">
            <Icon name="plus" :size="13" />
            添加节点
          </button>
        </div>
      </section>

      <section class="panel" style="margin-bottom: 0">
        <div class="panel-header">
          <div>
            <div class="panel-title">批量导入代理节点</div>
            <div class="panel-subtitle">每行一条，格式：代理地址 [可选备注]</div>
          </div>
        </div>
        <div class="panel-body">
          <textarea
            v-model="batchText"
            rows="4"
            class="textarea mono"
            placeholder="socks5h://u1:p1@1.1.1.1:1080 HK-ISP-1&#10;http://u2:p2@2.2.2.2:8080 US-ISP-2"
          ></textarea>
          <div style="margin-top: 12px">
            <button class="btn success sm" @click="addBatch">
              <Icon name="upload" :size="13" />
              批量入库
            </button>
          </div>
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">{{ channelMeta.name }} 代理节点库</div>
          <div class="panel-subtitle">仅本专区可见和绑定，支持独立探测出口 IP 与延迟</div>
        </div>
        <span class="pill tabular">共 {{ proxies.length }} 个节点</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>备注 / 协议</th>
              <th>代理主机与端口</th>
              <th>最近测速出口 IP / 延迟</th>
              <th style="width: 180px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="proxies.length === 0">
              <td colspan="4">
                <div class="empty-state">
                  <div class="empty-icon"><Icon name="shield" :size="20" /></div>
                  <div class="empty-title">暂无代理节点</div>
                  <div class="empty-desc">在上方添加 socks5h / socks5 / http 代理后，即可在账号池中强绑出口。</div>
                </div>
              </td>
            </tr>
            <tr v-for="px in proxies" :key="px.id">
              <td>
                <strong style="color: var(--ink)">{{ px.label }}</strong>
                <span class="pill" :class="px.protocol === 'socks5h' ? 'green' : 'blue'" style="margin-left: 8px">
                  {{ px.protocol }}
                </span>
              </td>
              <td class="mono tabular">{{ px.host }}:{{ px.port }}</td>
              <td class="tabular">
                <span v-if="px.exitIp" class="mono text-emerald" style="font-weight: 600">
                  {{ px.exitIp }} ({{ px.latencyMs }}ms)
                </span>
                <span v-else class="text-muted">未测速</span>
              </td>
              <td>
                <div class="row" style="gap: 6px">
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
    </section>
  </div>
</template>
