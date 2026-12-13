<template>
  <div class="cph-pro-settings-extra">
    <div class="sub-card" style="margin-top: 14px; margin-bottom: 14px">
      <div class="row" style="justify-content: space-between; margin-bottom: 10px">
        <div>
          <strong style="color: var(--ink); font-size: 13.5px">会话粘性与 Prompt Cache 亲和策略</strong>
          <div style="font-size: 12px; color: var(--muted); margin-top: 2px">
            同一会话持续路由至同一上游账号，最大化 Anthropic / DeepSeek 隐式与显式 Prompt Cache 命中率
          </div>
        </div>
        <label class="row" style="cursor: pointer; font-weight: 600">
          <input v-model="settings.stickyEnabled" type="checkbox" />
          <span>{{ settings.stickyEnabled !== false ? '已启用粘性' : '已关闭全局粘性' }}</span>
        </label>
      </div>
      <div class="grid-3">
        <div class="field">
          <label>会话识别模式 (stickyMode)</label>
          <select v-model="settings.stickyMode" class="select">
            <option value="header-or-hash">请求头 + 首轮对话指纹自动哈希（推荐）</option>
            <option value="header-only">仅显式 Session 请求头 (x-session-id 等)</option>
          </select>
        </div>
        <div class="field">
          <label>粘性账号满载等待窗口 (ms, 0~10000)</label>
          <input v-model.number="settings.stickyBusyWaitMs" type="number" min="0" max="10000" class="input tabular" />
        </div>
        <div class="field" style="display: flex; flex-direction: column; justify-content: flex-end; gap: 6px; padding-bottom: 4px">
          <label class="row" style="cursor: pointer; font-size: 12.5px; margin: 0">
            <input v-model="settings.stickyPreserveOnOverflow" type="checkbox" />
            <span>并发溢出换号时保留原粘性绑定</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12.5px; margin: 0">
            <input v-model="settings.stickyScopeByApiKey" type="checkbox" />
            <span>按 API Key 隔离粘性作用域</span>
          </label>
        </div>
      </div>
    </div>

    <div class="sub-card" style="margin-bottom: 12px">
      <div style="margin-bottom: 10px">
        <strong style="color: var(--ink); font-size: 13.5px">上游重试、超时与自动冷却基数</strong>
        <div style="font-size: 12px; color: var(--muted); margin-top: 2px">
          控制代理网关换号重试上限（总尝试 = 1 + 重试次数，各专区与全局路由规则可单独覆盖）、流式假死熔断与故障冷却时长
        </div>
      </div>
      <div class="grid-3">
        <div class="field">
          <label>全局默认最大重试次数 (0=不重试, 0~15)</label>
          <input v-model.number="settings.maxRetries" type="number" min="0" max="15" class="input tabular" />
        </div>
        <div class="field">
          <label>重试退避间隔 (ms, 0~10000)</label>
          <input v-model.number="settings.retryDelayMs" type="number" min="0" max="10000" class="input tabular" />
        </div>
        <div class="field" style="display: flex; flex-direction: column; justify-content: flex-end; gap: 6px; padding-bottom: 4px">
          <label class="row" style="cursor: pointer; font-size: 12.5px; margin: 0">
            <input v-model="settings.retryOn429" type="checkbox" />
            <span>遇 HTTP 429 限流自动换号重试</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12.5px; margin: 0">
            <input v-model="settings.retryOn5xx" type="checkbox" />
            <span>遇 5xx / 网络超时自动换号重试</span>
          </label>
        </div>
        <div class="field">
          <label>非流式请求超时 (ms)</label>
          <input v-model.number="settings.requestTimeoutMs" type="number" min="5000" max="300000" step="1000" class="input tabular" />
        </div>
        <div class="field">
          <label>流式首包/响应头超时 (ms)</label>
          <input v-model.number="settings.streamHeaderTimeoutMs" type="number" min="5000" max="300000" step="1000" class="input tabular" />
        </div>
        <div class="field">
          <label>流式输出假死熔断 (ms)</label>
          <input v-model.number="settings.streamIdleStallMs" type="number" min="5000" max="300000" step="1000" class="input tabular" />
        </div>
        <div class="field">
          <label>429 限流冷却基数 (秒)</label>
          <input v-model.number="settings.rateLimitCooldownSec" type="number" min="1" max="3600" class="input tabular" />
        </div>
        <div class="field">
          <label>401/403 鉴权失效冷却 (秒)</label>
          <input v-model.number="settings.authErrorCooldownSec" type="number" min="5" max="86400" class="input tabular" />
        </div>
        <div class="field">
          <label>通用异常冷却基数 (秒)</label>
          <input v-model.number="settings.errorCooldownSec" type="number" min="1" max="3600" class="input tabular" />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
defineProps({
  settings: {
    type: Object,
    required: true,
  },
});
</script>
