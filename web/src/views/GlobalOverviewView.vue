<template>
  <div style="--pod-accent: #6d28d9; --pod-tint: #f5f3ff">
    <header class="page-header" style="padding-bottom: 0">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              style="background: #ede9fe; color: #6d28d9; border-color: #ddd6fe"
            >
              <CphIcon name="chart" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">数据总览</h1>
                <span class="pill purple">全站 {{ channelsCount }} 舱汇总</span>
                <span class="pill blue">实时遥测与策略调优</span>
              </div>
              <p class="page-desc">
                细分展示全站趋势、积分消耗与配额、Prompt 缓存与会话粘性、重试熔断冷却及实时请求流水。
              </p>
            </div>
          </div>
          <div class="header-actions" style="gap: 8px; display: flex; flex-wrap: wrap">
            <button
              type="button"
              class="btn sm"
              style="height: 32px"
              :disabled="syncingQuotas"
              @click="syncAllQuotas"
            >
              <CphIcon name="gift" :size="14" />
              {{ syncingQuotas ? ' 同步积分中...' : ' 同步全站积分' }}
            </button>
            <button
              type="button"
              class="btn primary sm"
              style="height: 32px"
              :disabled="loading"
              @click="loadOverview"
            >
              <CphIcon name="refresh" :size="14" />
              {{ loading ? ' 刷新中...' : ' 刷新总览' }}
            </button>
          </div>
        </div>

        <nav class="tabs-bar" style="margin-top: 10px">
          <button
            v-for="item in SUB_TABS"
            :key="item.id"
            type="button"
            :class="['tab-btn', { active: activeTab === item.id }]"
            @click="switchTab(item.id)"
          >
            <CphIcon :name="item.icon" :size="14" />
            <span>{{ item.label }}</span>
            <span v-if="item.badge != null" class="tab-count tabular">{{ item.badge }}</span>
          </button>
        </nav>
      </div>
    </header>

    <div v-if="!data" class="workspace-body">
      <section class="panel" style="padding: 36px; text-align: center">
        <div v-if="loading" class="text-muted" style="display: flex; align-items: center; justify-content: center; gap: 10px">
          <span class="cph-spinner"></span>
          <span>正在加载全站总览报表...</span>
        </div>
        <div v-else>
          <div class="text-rose" style="margin-bottom: 10px">{{ errorMsg || '暂无全站统计数据' }}</div>
          <button type="button" class="btn sm primary" @click="loadOverview">重试加载</button>
        </div>
      </section>
    </div>

    <div v-else class="workspace-body">
      <!-- ════════════════════ TAB 1: SUMMARY ════════════════════ -->
      <div v-if="activeTab === 'summary'">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">全站总请求 / 成功率</div>
            <div class="kpi-value">
              <span>{{ fmtNum(ov.totalRequests) }}</span>
              <span class="pill green" style="margin-left: 8px; font-size: 12px">
                {{ pct(ov.successRate) }}%
              </span>
            </div>
            <div v-if="ov.totalRequests > 0" class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              均响 {{ ov.avgLatencyMs || 0 }}ms · 首字 {{ ov.avgTtftMs || 0 }}ms · {{ ov.avgOutputTps || 0 }} tok/s
            </div>
          </div>

          <div class="kpi-card">
            <div class="kpi-label">累计 Tokens / Prompt 缓存率</div>
            <div class="kpi-value text-accent">
              <span>{{ fmtNum(ov.totalTokens) }}</span>
              <span class="pill green" style="margin-left: 8px; font-size: 12px">
                缓存 {{ pct(ov.cacheHitRate) }}%
              </span>
            </div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              净入 {{ fmtNum(ov.totalUncachedInputTokens) }} · 命中 {{ fmtNum(ov.totalCachedTokens) }} · 出 {{ fmtNum(ov.totalOutputTokens) }}
            </div>
          </div>

          <div class="kpi-card">
            <div class="kpi-label">全站积分剩余 / 预估消耗</div>
            <div class="kpi-value text-emerald">
              <span>{{ fmtNum(ov.totalRemainCredits) }}</span>
              <span class="kpi-sub" style="margin-left: 6px">/ 消耗 {{ fmtCredits(ov.totalCreditsCost) }}</span>
            </div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              已探 {{ ov.probedAccountCount }}/{{ ov.totalAccountCount }} 号 · 7天内到期 {{ fmtNum(ov.expiringCredits7d) }}
            </div>
          </div>

          <div class="kpi-card">
            <div class="kpi-label">粘性亲和率 / 故障切换恢复</div>
            <div class="kpi-value text-amber">
              <span>{{ pct(ov.stickyHitRate) }}%</span>
              <span class="pill blue" style="margin-left: 8px; font-size: 12px">
                恢复 {{ ov.failoverRecovered }}/{{ ov.failoverRequests }}
              </span>
            </div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              今日签到 {{ ov.checkinSuccessToday }}/{{ ov.activityCountToday }} · 在途 {{ inFlightList.length }} · 粘性 {{ stickyList.length }}
            </div>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom: 16px">
          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div>
                <div class="panel-title">24 小时全站消耗、缓存命中与积分趋势</div>
                <div class="panel-subtitle">按北京时间分时聚合 · 直观对比 Token 流量与 Cache 命中率</div>
              </div>
            </div>
            <div class="panel-body">
              <div ref="trendEl" style="height: 250px; width: 100%"></div>
            </div>
          </section>

          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div>
                <div class="panel-title">近 30 天每日 Token 与积分消耗</div>
                <div class="panel-subtitle">紫色柱状为每日总 Token，橙色折线为按倍率加权预估积分消耗</div>
              </div>
            </div>
            <div class="panel-body">
              <div ref="dailyEl" style="height: 250px; width: 100%"></div>
            </div>
          </section>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">{{ channelsCount }} 大反代专区全景对比</div>
              <div class="panel-subtitle">展示各舱账号配额、调度粘性与重试配置、缓存命中率与预估积分消耗（点击专区名直达独立工作台）</div>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>反代专区</th>
                  <th>账号 / 强绑</th>
                  <th>调度 / 粘性 / 重试</th>
                  <th>剩余积分 (到期)</th>
                  <th>请求 / 成功率 / 耗时</th>
                  <th>Tokens (缓存命中)</th>
                  <th>预估消耗</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="ch in data.channels" :key="ch.channelId">
                  <td>
                    <button
                      type="button"
                      class="row"
                      style="background: none; border: none; cursor: pointer; padding: 0; gap: 8px"
                      @click="emit('open-channel', ch.channelId)"
                    >
                      <span
                        class="ch-badge"
                        :style="{
                          width: '24px',
                          height: '24px',
                          fontSize: '10px',
                          background: brand(ch.channelId).bg,
                          color: brand(ch.channelId).color,
                          borderColor: brand(ch.channelId).border,
                        }"
                      >
                        {{ brand(ch.channelId).icon }}
                      </span>
                      <strong style="color: var(--ink)">{{ ch.name }}</strong>
                    </button>
                  </td>
                  <td class="tabular">
                    {{ ch.enabledAccountCount }} / {{ ch.accountCount }}
                    <span class="text-muted" style="font-size: 11px">({{ ch.boundProxyCount }}代理)</span>
                  </td>
                  <td class="tabular" style="font-size: 12px">
                    <span class="pill">{{ ch.loadBalanceStrategy || 'expiry-first' }}</span>
                    <span class="pill blue" style="margin-left: 4px">
                      {{ Number(ch.sessionAffinityTtlSec || 0) === 0 ? '无粘性' : ch.sessionAffinityTtlSec + 's' }}
                    </span>
                    <span class="pill" style="margin-left: 4px">
                      {{ ch.maxRetries != null ? ch.maxRetries + '次' : '全局(' + globalRetryNum + ')' }}
                    </span>
                  </td>
                  <td class="tabular">
                    <strong v-if="ch.remainCredits != null" class="text-emerald">{{ fmtNum(ch.remainCredits) }}</strong>
                    <span v-else class="text-muted">—</span>
                    <div v-if="ch.expiringRemain > 0" class="text-amber" style="font-size: 11px">
                      将到期 {{ fmtNum(ch.expiringRemain) }}
                    </div>
                  </td>
                  <td class="tabular">
                    <div>
                      {{ ch.requests }}
                      <span class="text-muted" style="font-size: 12px">({{ pct(ch.successRate) }}%)</span>
                    </div>
                    <div v-if="ch.requests > 0" class="text-muted" style="font-size: 11px">
                      {{ ch.avgLatencyMs || 0 }}ms · 首字 {{ ch.avgTtftMs || 0 }}ms · {{ ch.avgOutputTps || 0 }} tok/s
                    </div>
                  </td>
                  <td class="tabular">
                    <strong>{{ fmtNum(ch.totalTokens) }}</strong>
                    <div v-if="ch.requests > 0" class="text-emerald" style="font-size: 11px">
                      缓存 {{ pct(ch.cacheHitRate) }}% · 粘性 {{ pct(ch.stickyHitRate) }}%
                    </div>
                  </td>
                  <td class="tabular mono">
                    <strong>{{ fmtCredits(ch.creditsCost) }}</strong>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <!-- ════════════════════ TAB 2: CREDITS ════════════════════ -->
      <div v-else-if="activeTab === 'credits'">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">全站总剩余官方积分</div>
            <div class="kpi-value text-emerald tabular">{{ fmtNum(ov.totalRemainCredits) }}</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              来自最近已同步的 {{ ov.probedAccountCount }}/{{ ov.totalAccountCount }} 个账号配额快照
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">反代加权预估总消耗</div>
            <div class="kpi-value text-accent tabular">{{ fmtCredits(ov.totalCreditsCost) }}</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              官方接口已上报已用 {{ fmtNum(ov.totalUsedCredits) }}（部分渠道不上报 used）
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">24 小时内即将到期积分</div>
            <div class="kpi-value text-amber tabular">{{ fmtNum(ov.expiringCredits24h) }}</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">FEFO 策略优先消耗最临期额度</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">7 天内即将到期积分</div>
            <div class="kpi-value tabular">{{ fmtNum(ov.expiringCredits7d) }}</div>
            <div class="text-muted" style="font-size: 11px; margin-top: 4px">建议开启每日自动签到与领奖续航</div>
          </div>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">各账号实时配额与积分消耗排行 ({{ accountList.length }})</div>
              <div class="panel-subtitle">
                区分展示上游「官方剩余 / 官方已用 / 最近到期包」与网关侧按模型倍率测算的「预估消耗 (未缓存入 + 0.1×缓存 + 4×输出)/1K × 倍率」
              </div>
            </div>
            <button type="button" class="btn primary sm" :disabled="syncingQuotas" @click="syncAllQuotas">
              {{ syncingQuotas ? '正在并发同步全站...' : '一键全站刷新官方余额' }}
            </button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>专区 / 账号</th>
                  <th>状态 / 套餐</th>
                  <th>官方剩余 / 已用 / 总额</th>
                  <th>临期额度 / 到期倒计时</th>
                  <th>反代请求 (24h / 累计)</th>
                  <th>预估消耗 (24h / 累计)</th>
                  <th>最近使用 / 同步</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!accountList.length">
                  <td colspan="7" class="text-muted" style="text-align: center; padding: 24px">暂无账号数据</td>
                </tr>
                <tr v-for="acc in accountList" :key="acc.accountId">
                  <td>
                    <span
                      class="pill"
                      :style="{
                        background: brand(acc.channelId).bg,
                        color: brand(acc.channelId).color,
                        borderColor: brand(acc.channelId).border,
                      }"
                    >
                      {{ acc.channelId }}
                    </span>
                    <strong style="margin-left: 6px; color: var(--ink)">{{ acc.accountName }}</strong>
                  </td>
                  <td>
                    <span :class="['pill', acc.enabled ? 'green' : 'red']">{{ acc.enabled ? '启用' : '停用' }}</span>
                    <span v-if="acc.planName" class="pill blue" style="margin-left: 4px">{{ acc.planName }}</span>
                  </td>
                  <td class="tabular mono">
                    <span v-if="acc.unlimited" class="pill green">无限额</span>
                    <strong v-else-if="acc.remainCredits != null" class="text-emerald">{{ fmtNum(acc.remainCredits) }}</strong>
                    <span v-else class="text-muted">待同步</span>
                    <span v-if="acc.usedCredits != null" class="text-muted" style="font-size: 11px">
                      / 用 {{ fmtNum(acc.usedCredits) }}
                    </span>
                    <span v-if="acc.totalCredits != null" class="text-muted" style="font-size: 11px">
                      / 总 {{ fmtNum(acc.totalCredits) }}
                    </span>
                  </td>
                  <td class="tabular" style="font-size: 12px">
                    <span v-if="acc.expiringRemain > 0" class="text-amber">{{ fmtNum(acc.expiringRemain) }} · </span>
                    <span :class="expiryInfo(acc.nearestExpiryAt).urgent ? 'text-rose' : 'text-muted'">
                      {{ expiryInfo(acc.nearestExpiryAt).text }}
                    </span>
                  </td>
                  <td class="tabular">
                    {{ acc.requests24h }} / <strong>{{ acc.requests }}</strong>
                    <span class="text-muted" style="font-size: 11px">({{ pct(acc.successRate) }}%)</span>
                  </td>
                  <td class="tabular mono">
                    <span class="text-accent">{{ fmtCredits(acc.creditsCost24h) }}</span>
                    <span class="text-muted"> / {{ fmtCredits(acc.creditsCost) }}</span>
                  </td>
                  <td class="tabular text-muted" style="font-size: 11px">
                    <div>调 {{ acc.lastUsedAt ? fmtTime(acc.lastUsedAt) : '—' }}</div>
                    <div>刷 {{ acc.quotaUpdatedAt ? fmtTime(acc.quotaUpdatedAt) : '—' }}</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <div class="grid-2">
          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div>
                <div class="panel-title">按模型倍率与积分消耗排行 ({{ modelList.length }})</div>
                <div class="panel-subtitle">展示各模型计费倍率、Token 构成与累计预估积分</div>
              </div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>模型 / 渠道</th>
                    <th>倍率</th>
                    <th>请求数</th>
                    <th>Tokens (净入/缓存/出)</th>
                    <th>预估消耗</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!modelList.length">
                    <td colspan="5" class="text-muted" style="text-align: center; padding: 20px">暂无模型调用记录</td>
                  </tr>
                  <tr v-for="m in modelList" :key="m.channelId + '::' + m.model">
                    <td>
                      <div class="mono" style="font-weight: 700; color: var(--ink); font-size: 12.5px">{{ m.model }}</div>
                      <span class="pill" style="font-size: 10.5px; margin-top: 2px">{{ m.channelId }}</span>
                    </td>
                    <td class="mono tabular">
                      <span v-if="m.creditsTag" class="pill green">{{ m.creditsTag }}</span>
                      <span v-else class="text-muted">—</span>
                    </td>
                    <td class="tabular">{{ m.requests }} ({{ pct(m.successRate) }}%)</td>
                    <td class="tabular mono" style="font-size: 11.5px">
                      {{ fmtNum(m.uncachedInputTokens) }} / {{ fmtNum(m.cachedTokens) }} / {{ fmtNum(m.outputTokens) }}
                    </td>
                    <td class="tabular mono"><strong>{{ fmtCredits(m.creditsCost) }}</strong></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div>
                <div class="panel-title">按 API Key 积分与 Token 归因 ({{ apiKeyList.length }})</div>
                <div class="panel-subtitle">各分发密钥的消耗分摊与缓存效率审计</div>
              </div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>API Key 名称</th>
                    <th>请求 (粘性)</th>
                    <th>缓存命中率</th>
                    <th>累计 Tokens</th>
                    <th>预估积分</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!apiKeyList.length">
                    <td colspan="5" class="text-muted" style="text-align: center; padding: 20px">暂无 API Key 调用统计</td>
                  </tr>
                  <tr v-for="ak in apiKeyList" :key="ak.keyName">
                    <td><strong>{{ ak.keyName }}</strong></td>
                    <td class="tabular">{{ ak.requests }} <span class="text-muted">(粘 {{ ak.stickyHits }})</span></td>
                    <td class="tabular text-emerald">{{ pct(ak.cacheHitRate) }}%</td>
                    <td class="tabular mono">{{ fmtNum(ak.totalTokens) }}</td>
                    <td class="tabular mono"><strong>{{ fmtCredits(ak.creditsCost) }}</strong></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>

      <!-- ════════════════════ TAB 3: CACHE & STICKY ════════════════════ -->
      <div v-else-if="activeTab === 'cache'">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Prompt Cache Token 命中率</div>
            <div class="kpi-value text-emerald tabular">{{ pct(ov.cacheHitRate) }}%</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              累计已省输入 {{ fmtNum(ov.totalCachedTokens) }} / {{ fmtNum(ov.totalInputTokens) }} Tokens
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">请求级缓存命中占比</div>
            <div class="kpi-value text-accent tabular">{{ pct(ov.cacheRequestHitRate) }}%</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              {{ ov.cachedRequests }} / {{ ov.successRequests }} 次成功请求实际触发了缓存读
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">会话粘性路由命中率</div>
            <div class="kpi-value text-amber tabular">{{ pct(ov.stickyHitRate) }}%</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">
              {{ ov.stickyHits }} / {{ ov.totalRequests }} 次请求固定在同一上游账号
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">当前活跃粘性会话数</div>
            <div class="kpi-value tabular">{{ stickyList.length }}</div>
            <div class="text-muted" style="font-size: 11px; margin-top: 4px">
              模式：{{ inlineSettings.stickyEnabled ? inlineSettings.stickyMode : '全局关闭' }} · 等待 {{ inlineSettings.stickyBusyWaitMs }}ms
            </div>
          </div>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">24 小时缓存节省 Token 分布与粘性命中率</div>
              <div class="panel-subtitle">绿色柱状为缓存命中节省量，蓝色柱状为未缓存实付输入量，橙色曲线为小时粘性亲和率</div>
            </div>
          </div>
          <div class="panel-body">
            <div ref="cacheChartEl" style="height: 245px; width: 100%"></div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">会话粘性引擎设置 (Session Sticky &amp; Prompt Cache)</div>
              <div class="panel-subtitle">保护多轮工具调用不断触 Prompt Cache；保存后全局路由与各分舱即时生效</div>
            </div>
            <button type="button" class="btn primary sm" :disabled="savingSettings" @click="saveInlineSettings(false)">
              {{ savingSettings ? '保存中...' : '保存粘性配置' }}
            </button>
          </div>
          <div class="panel-body">
            <div class="sub-card" style="margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap">
              <div>
                <strong style="color: var(--ink)">启用全局会话粘性路由 (stickyEnabled)</strong>
                <div style="font-size: 12px; color: var(--muted)">关闭后全局与分舱均逐次按策略选号（适合压测或完全均摊）</div>
              </div>
              <label class="row" style="cursor: pointer; font-weight: 600">
                <input v-model="inlineSettings.stickyEnabled" type="checkbox" />
                <span>{{ inlineSettings.stickyEnabled ? '已启用' : '已关闭' }}</span>
              </label>
            </div>
            <div class="grid-3">
              <div class="field">
                <label>会话识别模式</label>
                <select v-model="inlineSettings.stickyMode" class="select">
                  <option value="header-or-hash">显式头 + 对话首轮指纹自动哈希 (推荐)</option>
                  <option value="header-only">仅显式 Session 头 (x-session-id 等)</option>
                </select>
              </div>
              <div class="field">
                <label>默认粘性 TTL (秒, 0~86400)</label>
                <input v-model.number="inlineSettings.defaultStickyTtlSec" type="number" min="0" max="86400" class="input tabular" />
              </div>
              <div class="field">
                <label>粘性账号满载等待窗口 (ms, 0~10000)</label>
                <input v-model.number="inlineSettings.stickyBusyWaitMs" type="number" min="0" max="10000" class="input tabular" />
              </div>
            </div>
            <div class="row" style="gap: 18px; flex-wrap: wrap; margin-top: 4px">
              <label class="row" style="cursor: pointer; font-size: 13px">
                <input v-model="inlineSettings.stickyPreserveOnOverflow" type="checkbox" />
                <span>并发满载被迫换号时保留原粘性绑定（后续请求回归主号继续命中缓存）</span>
              </label>
              <label class="row" style="cursor: pointer; font-size: 13px">
                <input v-model="inlineSettings.stickyScopeByApiKey" type="checkbox" />
                <span>按 API Key 隔离粘性作用域</span>
              </label>
              <label class="row" style="cursor: pointer; font-size: 13px">
                <input v-model="syncStickyToChannels" type="checkbox" />
                <span>保存时同时更新全部非直连专区的默认粘性 TTL</span>
              </label>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">当前活跃粘性会话绑定 ({{ stickyList.length }})</div>
              <div class="panel-subtitle">展示当前内存中的会话与账号亲和映射；支持单条精准驱逐或一键全部重置</div>
            </div>
            <button type="button" class="btn danger sm" :disabled="!stickyList.length" @click="clearAllSticky">
              清空全部粘性会话
            </button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>会话键 (Scope::Session)</th>
                  <th>绑定专区 / 账号名称</th>
                  <th>上游模型</th>
                  <th>实时并发 / 剩余积分</th>
                  <th>剩余有效期</th>
                  <th style="width: 90px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!stickyList.length">
                  <td colspan="6" class="text-muted" style="text-align: center; padding: 22px">当前无活跃粘性会话</td>
                </tr>
                <tr v-for="s in stickyList" :key="s.stickyKey">
                  <td class="mono" style="font-size: 11.5px; max-width: 280px; overflow: hidden; text-overflow: ellipsis" :title="s.stickyKey">
                    {{ s.stickyKey }}
                  </td>
                  <td>
                    <span class="pill blue">{{ s.channelName || s.channelId }}</span>
                    <strong style="margin-left: 6px; color: var(--ink)">{{ s.accountName || s.accountId }}</strong>
                  </td>
                  <td class="mono" style="font-size: 12px">{{ s.upstreamModel }}</td>
                  <td class="tabular mono" style="font-size: 12px">
                    {{ s.inFlight ?? 0 }} / {{ s.maxConcurrency ?? '—' }}
                    <span v-if="s.remainCredits != null" class="text-emerald" style="margin-left: 6px">
                      · 余 {{ fmtNum(s.remainCredits) }}
                    </span>
                  </td>
                  <td class="tabular">{{ Math.max(1, Math.round((s.expiresAt - nowTick) / 1000)) }}s</td>
                  <td>
                    <button type="button" class="btn sm danger" @click="evictSticky(s.stickyKey)">驱逐</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">各模型 Prompt Cache 与粘性命中对比 ({{ modelList.length }})</div>
              <div class="panel-subtitle">评估各上游模型在真实长对话下的缓存效率</div>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>模型 / 渠道</th>
                  <th>总输入 Tokens</th>
                  <th>缓存命中 Tokens</th>
                  <th>Token 缓存命中率</th>
                  <th>粘性命中数 (比例)</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in modelList" :key="'cache-' + m.channelId + '::' + m.model">
                  <td>
                    <strong class="mono">{{ m.model }}</strong>
                    <span class="pill" style="margin-left: 6px; font-size: 10.5px">{{ m.channelId }}</span>
                  </td>
                  <td class="tabular mono">{{ fmtNum(m.inputTokens) }}</td>
                  <td class="tabular mono text-emerald">{{ fmtNum(m.cachedTokens) }}</td>
                  <td class="tabular"><strong class="text-emerald">{{ pct(m.cacheHitRate) }}%</strong></td>
                  <td class="tabular">{{ m.stickyHits }} / {{ m.requests }} ({{ pct(m.stickyHitRate) }}%)</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <!-- ════════════════════ TAB 4: RELIABILITY & RETRIES ════════════════════ -->
      <div v-else-if="activeTab === 'reliability'">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">发生重试/故障切换请求数</div>
            <div class="kpi-value tabular">{{ failoverInfo.totalFailovers }}</div>
            <div class="text-muted tabular" style="font-size: 11px; margin-top: 4px">attempts_count &gt; 1 的请求总数</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">切换后最终成功恢复</div>
            <div class="kpi-value text-emerald tabular">
              {{ failoverInfo.recoveredFailovers }}
              <span class="kpi-sub" style="margin-left: 6px">
                ({{ failoverInfo.totalFailovers > 0 ? pct(failoverInfo.recoveredFailovers / failoverInfo.totalFailovers) + '%' : '100%' }})
              </span>
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">当前处于冷却中记录</div>
            <div class="kpi-value text-amber tabular">{{ cooldownList.length }}</div>
            <div class="text-muted" style="font-size: 11px; margin-top: 4px">429/401/5xx 自动指数退避冷却</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">全站失败请求总数 (非2xx)</div>
            <div class="kpi-value text-rose tabular">{{ failoverInfo.failedRequests }}</div>
            <div class="text-muted" style="font-size: 11px; margin-top: 4px">当前全局默认重试 {{ inlineSettings.maxRetries }} 次</div>
          </div>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">重试策略、超时阈值与冷却时间全局设置</div>
              <div class="panel-subtitle">
                控制单次网关请求允许的最大重试换号次数（总尝试 = 1 + 重试次数）、HTTP 429/5xx 重试开关、流式假死熔断与故障冷却时长
              </div>
            </div>
            <button type="button" class="btn primary sm" :disabled="savingSettings" @click="saveInlineSettings(true)">
              {{ savingSettings ? '保存中...' : '保存重试与超时配置' }}
            </button>
          </div>
          <div class="panel-body">
            <div class="grid-3">
              <div class="field">
                <label>全局默认最大重试次数 (0=不重试, 0~15)</label>
                <input v-model.number="inlineSettings.maxRetries" type="number" min="0" max="15" class="input tabular" />
              </div>
              <div class="field">
                <label>重试退避间隔 (ms, 0~10000)</label>
                <input v-model.number="inlineSettings.retryDelayMs" type="number" min="0" max="10000" class="input tabular" />
              </div>
              <div class="field" style="display: flex; flex-direction: column; justify-content: flex-end; gap: 6px; padding-bottom: 4px">
                <label class="row" style="cursor: pointer; font-size: 13px; margin: 0">
                  <input v-model="inlineSettings.retryOn429" type="checkbox" />
                  <span>遇 HTTP 429 限流时自动换号重试</span>
                </label>
                <label class="row" style="cursor: pointer; font-size: 13px; margin: 0">
                  <input v-model="inlineSettings.retryOn5xx" type="checkbox" />
                  <span>遇 5xx / 网络异常时自动换号重试</span>
                </label>
              </div>
              <div class="field">
                <label>非流式请求超时 (ms)</label>
                <input v-model.number="inlineSettings.requestTimeoutMs" type="number" min="5000" max="300000" step="1000" class="input tabular" />
              </div>
              <div class="field">
                <label>流式首包/响应头超时 (ms)</label>
                <input v-model.number="inlineSettings.streamHeaderTimeoutMs" type="number" min="5000" max="300000" step="1000" class="input tabular" />
              </div>
              <div class="field">
                <label>流式输出假死熔断阈值 (ms)</label>
                <input v-model.number="inlineSettings.streamIdleStallMs" type="number" min="5000" max="300000" step="1000" class="input tabular" />
              </div>
              <div class="field">
                <label>429 限流默认冷却 (秒)</label>
                <input v-model.number="inlineSettings.rateLimitCooldownSec" type="number" min="1" max="3600" class="input tabular" />
              </div>
              <div class="field">
                <label>401/403 鉴权失效冷却 (秒)</label>
                <input v-model.number="inlineSettings.authErrorCooldownSec" type="number" min="5" max="86400" class="input tabular" />
              </div>
              <div class="field">
                <label>通用异常冷却基数 (秒)</label>
                <input v-model.number="inlineSettings.errorCooldownSec" type="number" min="1" max="3600" class="input tabular" />
              </div>
            </div>
            <label class="row" style="cursor: pointer; font-size: 13px; color: var(--ink-secondary); margin-top: 4px">
              <input v-model="clearRetryOverridesOnSave" type="checkbox" />
              <span>保存时清除所有分舱与路由规则的单独重试覆盖，使全站统一继承上述「最大重试次数」</span>
            </label>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">当前处于冷却期的账号/模型 ({{ cooldownList.length }})</div>
              <div class="panel-subtitle">当账号触发限流或上游报错时进入冷却并启用半开探测，支持人工立即解封</div>
            </div>
            <button type="button" class="btn danger sm" :disabled="!cooldownList.length" @click="clearCooldown()">
              一键全部解封
            </button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>专区 / 账号</th>
                  <th>受限模型</th>
                  <th>连续失败</th>
                  <th>剩余冷却</th>
                  <th>最近错误原因</th>
                  <th style="width: 95px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!cooldownList.length">
                  <td colspan="6" class="text-muted" style="text-align: center; padding: 22px">
                    当前全站无冷却账号，所有节点健康在线
                  </td>
                </tr>
                <tr v-for="cd in cooldownList" :key="cd.accountId + '::' + cd.model">
                  <td>
                    <span class="pill blue">{{ cd.channelName || cd.channelId }}</span>
                    <strong style="margin-left: 6px">{{ cd.accountName }}</strong>
                  </td>
                  <td class="mono" style="font-size: 12px">{{ cd.model }}</td>
                  <td class="tabular">
                    <span class="pill amber">{{ cd.consecutiveFailures }} 次</span>
                  </td>
                  <td class="tabular text-rose">{{ cd.remainingSec }}s</td>
                  <td class="mono text-muted" style="font-size: 11.5px; max-width: 280px; overflow: hidden; text-overflow: ellipsis" :title="cd.reason || ''">
                    {{ cd.reason || '—' }}
                  </td>
                  <td>
                    <button type="button" class="btn sm" @click="clearCooldown(cd.accountId, cd.model)">立即解封</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <div class="grid-2">
          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div>
                <div class="panel-title">高频上游错误聚合 ({{ (failoverInfo.topErrors || []).length }})</div>
                <div class="panel-subtitle">按专区、模型与 HTTP 状态码归类最近异常</div>
              </div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>状态 / 专区</th>
                    <th>模型</th>
                    <th>错误次数</th>
                    <th>错误摘要</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!(failoverInfo.topErrors || []).length">
                    <td colspan="4" class="text-muted" style="text-align: center; padding: 20px">暂无错误聚合记录</td>
                  </tr>
                  <tr v-for="(err, idx) in failoverInfo.topErrors || []" :key="idx">
                    <td>
                      <span class="pill red">{{ err.statusCode }}</span>
                      <span class="pill" style="margin-left: 4px">{{ err.channelId }}</span>
                    </td>
                    <td class="mono" style="font-size: 12px">{{ err.model }}</td>
                    <td class="tabular"><strong>{{ err.count }}</strong></td>
                    <td class="mono text-muted" style="font-size: 11.5px; max-width: 240px; overflow: hidden; text-overflow: ellipsis" :title="err.errorSample">
                      {{ err.errorSample }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel" style="margin-bottom: 0">
            <div class="panel-header">
              <div>
                <div class="panel-title">各分舱重试与粘性策略配置总览</div>
                <div class="panel-subtitle">可点击专区直接前往对应分舱修改该分舱重试上限与选号策略</div>
              </div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>反代专区</th>
                    <th>最大重试</th>
                    <th>粘性 TTL</th>
                    <th>默认并发</th>
                    <th>切换请求</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="ch in data.channels" :key="'rel-' + ch.channelId">
                    <td>
                      <button
                        type="button"
                        style="background: none; border: none; cursor: pointer; padding: 0; font-weight: 600; color: var(--ink)"
                        @click="emit('open-channel', ch.channelId)"
                      >
                        {{ ch.name }}
                      </button>
                    </td>
                    <td class="tabular">{{ ch.maxRetries != null ? ch.maxRetries + ' 次' : '继承 (' + globalRetryNum + ')' }}</td>
                    <td class="tabular">{{ Number(ch.sessionAffinityTtlSec || 0) === 0 ? '关闭' : ch.sessionAffinityTtlSec + 's' }}</td>
                    <td class="tabular">{{ ch.defaultMaxConcurrency }}</td>
                    <td class="tabular">{{ ch.failoverCount || 0 }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>

      <!-- ════════════════════ TAB 5: LIVE & LOGS ════════════════════ -->
      <div v-else-if="activeTab === 'live'">
        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">实时在途请求监控 (In-Flight Requests)</div>
              <div class="panel-subtitle">实时追踪当前正在生成的上游请求、绑定代理与耗时，支持一键强杀并释放并发槽位</div>
            </div>
            <div class="row" style="gap: 8px">
              <span :class="['pill', inFlightList.length ? 'blue' : 'green']">当前在途 {{ inFlightList.length }} 个</span>
              <button type="button" class="btn sm" @click="refreshInFlight">刷新在途</button>
            </div>
          </div>
          <div v-if="inFlightList.length" class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>请求 ID</th>
                  <th>专区 / 账号</th>
                  <th>模型 → 上游</th>
                  <th>代理出口</th>
                  <th>已耗时</th>
                  <th style="width: 110px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="reqItem in inFlightList" :key="reqItem.id">
                  <td class="mono" style="font-size: 11.5px">{{ reqItem.id }}</td>
                  <td>
                    <span class="pill blue">{{ reqItem.channelId }}</span>
                    <strong style="margin-left: 6px">{{ reqItem.accountName }}</strong>
                  </td>
                  <td class="mono" style="font-size: 12px">{{ reqItem.model }} → {{ reqItem.upstreamModel }}</td>
                  <td class="mono text-muted" style="font-size: 11.5px">{{ reqItem.proxyLabel }}</td>
                  <td class="tabular">{{ reqItem.elapsedMs }}ms</td>
                  <td>
                    <button type="button" class="btn sm danger" @click="abortInFlight(reqItem.id)">强杀中止</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header" style="flex-wrap: wrap; gap: 10px">
            <div>
              <div class="panel-title">全站反代请求流水 ({{ data.recentLogsTotal ?? logRows.length }})</div>
              <div class="panel-subtitle">支持按专区、状态码、粘性命中、切换与关键词多维过滤，点击「详情」回放报文与轨迹</div>
            </div>
            <div class="row" style="gap: 6px; flex-wrap: wrap">
              <select v-model="filters.channelId" class="select" style="width: 145px; padding: 4px 8px" @change="resetLogQuery">
                <option value="">全部 {{ channelsCount }} 个专区</option>
                <option v-for="ch in data.channels" :key="'flt-' + ch.channelId" :value="ch.channelId">{{ ch.name }}</option>
              </select>
              <select v-model="filters.statusGroup" class="select" style="width: 98px; padding: 4px 8px" @change="resetLogQuery">
                <option value="">全部状态</option>
                <option value="2xx">2xx 成功</option>
                <option value="4xx">4xx 错误</option>
                <option value="5xx">5xx 错误</option>
              </select>
              <select v-model="filters.stickyHit" class="select" style="width: 112px; padding: 4px 8px" @change="resetLogQuery">
                <option value="">全部粘性</option>
                <option value="1">仅粘性命中</option>
                <option value="0">未命中粘性</option>
              </select>
              <label class="row" style="cursor: pointer; font-size: 12px">
                <input v-model="filters.onlyErrors" type="checkbox" @change="resetLogQuery" />
                <span>仅报错</span>
              </label>
              <label class="row" style="cursor: pointer; font-size: 12px">
                <input v-model="filters.onlyFailover" type="checkbox" @change="resetLogQuery" />
                <span>仅切换</span>
              </label>
              <input
                v-model="filters.q"
                class="input"
                style="width: 145px; padding: 4px 8px"
                placeholder="搜模型/账号/错误..."
                @keyup.enter="resetLogQuery"
              />
              <button type="button" class="btn sm" @click="resetLogQuery">查询</button>
              <button type="button" class="btn sm" @click="exportLogs('json')">导出 JSON</button>
              <button type="button" class="btn sm" @click="exportLogs('csv')">导出 CSV</button>
              <button type="button" class="btn sm danger" @click="clearLogs">清空日志</button>
            </div>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>专区 / 账号</th>
                  <th>模型 / 来源 / 粘性</th>
                  <th>状态 / 首字 / 耗时 / 流速</th>
                  <th>Tokens (入/出/缓)</th>
                  <th>消耗积分</th>
                  <th>代理出口</th>
                  <th style="width: 72px">详情</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!logRows.length">
                  <td colspan="8" class="text-muted" style="text-align: center; padding: 26px">暂无匹配的反代请求记录</td>
                </tr>
                <tr v-for="row in logRows" :key="row.id">
                  <td class="mono text-muted" style="font-size: 11.5px; white-space: nowrap">{{ fmtTime(row.created_at) }}</td>
                  <td>
                    <span
                      class="pill"
                      :style="{
                        background: brand(row.channel_id).bg,
                        color: brand(row.channel_id).color,
                        borderColor: brand(row.channel_id).border,
                      }"
                    >
                      {{ row.channel_id }}
                    </span>
                    <span style="margin-left: 6px; font-weight: 600">{{ row.account_name || row.account_id }}</span>
                  </td>
                  <td>
                    <span class="mono" style="font-size: 12px; font-weight: 600">{{ row.model }}</span>
                    <span v-if="row.is_test" class="pill amber" style="margin-left: 4px">实测</span>
                    <span v-else class="pill" style="margin-left: 4px">{{ row.route_source }}</span>
                    <span v-if="Number(row.sticky_hit) === 1" class="pill green" style="margin-left: 4px">粘性</span>
                    <span v-if="(row.attempts_count || parseTrace(row.trace_json).length) > 1" class="pill amber" style="margin-left: 4px">
                      尝试 {{ row.attempts_count || parseTrace(row.trace_json).length }} 次
                    </span>
                  </td>
                  <td class="tabular">
                    <span :class="['pill', row.status_code >= 200 && row.status_code < 300 ? 'green' : 'red']">
                      {{ row.status_code }}
                    </span>
                    <span v-if="row.ttft_ms != null" class="text-muted" style="margin-left: 6px; font-size: 11px">
                      首字 {{ row.ttft_ms }}ms ·
                    </span>
                    <span style="font-size: 12px; margin-left: 4px">{{ row.latency_ms }}ms</span>
                    <span v-if="rowTps(row)" class="pill blue" style="margin-left: 4px">
                      {{ rowTps(row).toFixed(1) }} tok/s
                    </span>
                  </td>
                  <td class="tabular mono" style="font-size: 11.5px">
                    {{ row.input_tokens }} / {{ row.output_tokens }} / {{ row.cached_tokens }}
                  </td>
                  <td class="tabular mono" style="font-size: 12px">
                    <strong v-if="Number(row.credits_cost || 0) > 0">{{ fmtCredits(row.credits_cost) }}</strong>
                    <span v-else class="text-muted">—</span>
                  </td>
                  <td class="mono text-muted" style="font-size: 11.5px">{{ row.proxy_label || 'direct' }}</td>
                  <td>
                    <button type="button" class="btn sm" @click="detailRow = row">详情</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div
            class="row"
            style="justify-content: space-between; padding: 10px 16px; border-top: 1px solid var(--border); font-size: 12px"
          >
            <span class="text-muted">
              {{
                logRows.length
                  ? `第 ${logOffset + 1} - ${logOffset + logRows.length} 条 / 共 ${data.recentLogsTotal ?? logRows.length} 条`
                  : '共 0 条记录'
              }}
            </span>
            <div class="row" style="gap: 6px">
              <button type="button" class="btn sm" :disabled="logOffset <= 0" @click="pageLogs(-1)">上一页</button>
              <button
                type="button"
                class="btn sm"
                :disabled="logOffset + LOG_LIMIT >= (data.recentLogsTotal ?? 0)"
                @click="pageLogs(1)"
              >
                下一页
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>

    <!-- ════════════════════ REQUEST DETAIL MODAL ════════════════════ -->
    <div v-if="detailRow" class="modal-mask" @click.self="detailRow = null">
      <div class="modal-box" style="max-width: 780px">
        <div class="modal-header">
          <div class="modal-title">全站请求追踪与故障切换回放</div>
          <button type="button" class="btn ghost icon-only" aria-label="关闭" @click="detailRow = null">
            <CphIcon name="close" :size="16" />
          </button>
        </div>

        <div class="grid-2" style="margin-bottom: 12px">
          <div class="sub-card">
            <div style="font-size: 11px; color: var(--muted)">专区 / 账号 / 模型</div>
            <div style="font-weight: 700; margin-top: 2px">
              [{{ detailRow.channel_id }}] {{ detailRow.account_name || detailRow.account_id }}
            </div>
            <div class="mono" style="font-size: 12px; color: var(--muted); margin-top: 2px">
              {{ detailRow.model }} → {{ detailRow.upstream_model || detailRow.model }}
            </div>
          </div>
          <div class="sub-card">
            <div style="font-size: 11px; color: var(--muted)">代理出口 / API Key</div>
            <div class="mono" style="font-weight: 700; margin-top: 2px">{{ detailRow.proxy_label || 'direct' }}</div>
            <div style="font-size: 12px; color: var(--muted); margin-top: 2px">
              密钥：{{ detailRow.api_key_name || '公开 / 默认' }} · {{ fmtTime(detailRow.created_at) }}
            </div>
          </div>
        </div>

        <div class="row tabular" style="margin-bottom: 14px; gap: 6px; flex-wrap: wrap">
          <span :class="['pill', detailRow.status_code >= 200 && detailRow.status_code < 300 ? 'green' : 'red']">
            HTTP {{ detailRow.status_code }}
          </span>
          <span v-if="detailRow.ttft_ms != null" class="pill">TTFT {{ detailRow.ttft_ms }}ms</span>
          <span class="pill">总耗时 {{ detailRow.latency_ms }}ms</span>
          <span v-if="rowTps(detailRow)" class="pill blue">{{ rowTps(detailRow).toFixed(1) }} tok/s</span>
          <span v-if="Number(detailRow.sticky_hit) === 1" class="pill green">粘性命中</span>
          <span v-if="(detailRow.attempts_count || 1) > 1" class="pill amber">尝试 {{ detailRow.attempts_count }} 次</span>
          <span class="pill">
            Tokens {{ detailRow.input_tokens }} / {{ detailRow.output_tokens }} / 缓 {{ detailRow.cached_tokens }}
          </span>
          <span v-if="Number(detailRow.credits_cost || 0) > 0" class="pill purple mono">
            预估消耗 {{ fmtCredits(detailRow.credits_cost) }} (倍率 {{ detailRow.credit_multiplier ?? '—' }})
          </span>
        </div>

        <div v-if="detailRow.disguise_report" class="field">
          <label>1:1 客户端伪装报告</label>
          <div class="code-block" style="max-height: 160px">{{ detailRow.disguise_report }}</div>
        </div>

        <div v-if="detailRow.error_msg" class="field">
          <label>错误详情</label>
          <div class="code-block text-rose" style="max-height: 150px">{{ detailRow.error_msg }}</div>
        </div>

        <div v-if="detailRow.debug_req_json" class="field">
          <label>完整脱敏请求快照 (Inbound + Upstream)</label>
          <div class="code-block" style="max-height: 240px">{{ fmtDebug(detailRow.debug_req_json) }}</div>
        </div>

        <div v-if="detailRow.debug_res_json" class="field">
          <label>完整响应与回复快照 (Reply + Reasoning + Raw)</label>
          <div class="code-block" style="max-height: 260px">{{ fmtDebug(detailRow.debug_res_json) }}</div>
        </div>

        <div v-if="parseTrace(detailRow.trace_json).length" class="field">
          <label>路由尝试与故障切换轨迹 ({{ parseTrace(detailRow.trace_json).length }} 步)</label>
          <div class="trace-list">
            <div v-for="(step, idx) in parseTrace(detailRow.trace_json)" :key="idx" class="trace-step">
              <div>
                <div class="row" style="gap: 6px">
                  <span class="pill blue">#{{ step.attempt }}</span>
                  <strong>{{ step.channelId }}</strong>
                  <span class="mono">{{ step.accountName }}</span>
                  <span v-if="step.stickyHit" class="pill green">粘性命中</span>
                </div>
                <div class="mono text-muted" style="font-size: 11px; margin-top: 4px">出口：{{ step.proxyLabel }}</div>
                <div v-if="step.error" class="text-rose" style="font-size: 11px; margin-top: 3px">{{ step.error }}</div>
              </div>
              <div class="row tabular" style="flex-shrink: 0; gap: 6px">
                <span :class="['pill', step.statusCode >= 200 && step.statusCode < 300 ? 'green' : 'red']">
                  {{ step.statusCode }}
                </span>
                <span class="text-muted">{{ step.latencyMs }}ms</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';

const VALID_TABS = ['summary', 'credits', 'cache', 'reliability', 'live'];
const LOG_LIMIT = 50;

const CphIcon = (props) => {
  const R = globalThis.__CPH_RUNTIME__;
  return R.vue.createVNode(R.Icon, props);
};

const emit = defineEmits(['notify', 'open-channel']);

function parseHashTab() {
  if (typeof window === 'undefined') return 'summary';
  const parts = window.location.hash.replace(/^#\/?/, '').split('/');
  return parts[0] === 'overview' && VALID_TABS.includes(parts[1]) ? parts[1] : 'summary';
}

const activeTab = ref(parseHashTab());
const data = ref(null);
const loading = ref(false);
const errorMsg = ref('');
const syncingQuotas = ref(false);
const savingSettings = ref(false);
const syncStickyToChannels = ref(false);
const clearRetryOverridesOnSave = ref(false);
const detailRow = ref(null);
const inFlightList = ref([]);
const logOffset = ref(0);
const nowTick = ref(Date.now());
const filters = ref({
  channelId: '',
  statusGroup: '',
  stickyHit: '',
  onlyErrors: false,
  onlyFailover: false,
  q: '',
});
const inlineSettings = ref({
  stickyEnabled: true,
  stickyMode: 'header-or-hash',
  defaultStickyTtlSec: 1800,
  stickyBusyWaitMs: 1500,
  stickyPreserveOnOverflow: true,
  stickyScopeByApiKey: true,
  maxRetries: 3,
  retryOn429: true,
  retryOn5xx: true,
  retryDelayMs: 0,
  requestTimeoutMs: 60000,
  streamHeaderTimeoutMs: 60000,
  streamIdleStallMs: 60000,
  rateLimitCooldownSec: 60,
  authErrorCooldownSec: 300,
  errorCooldownSec: 30,
});

const trendEl = ref(null);
const dailyEl = ref(null);
const cacheChartEl = ref(null);

let trendChart = null;
let dailyChart = null;
let cacheChart = null;
let secTimer = null;

const rt = () => globalThis.__CPH_RUNTIME__;
const fmtNum = (n) => rt().formatNumber(n);
const brand = (cid) => rt().getChannelBrand(cid);
const expiryInfo = (ts) => rt().formatExpiryCountdown(ts);
const rowTps = (r) => rt().calcTps(r.output_tokens, r.latency_ms, r.ttft_ms, r.output_tps);
const fmtDebug = (raw) => rt().fmtDebug(raw);
const pct = (v) => Math.round(Number(v || 0) * 1000) / 10;
const fmtCredits = (v) => {
  const n = Number(v || 0);
  return n >= 1000 ? fmtNum(Math.round(n)) : n.toFixed(2).replace(/\.00$/, '');
};
const fmtTime = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });

function parseTrace(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

const ov = computed(() => data.value?.overview || {});
const channelsCount = computed(() => data.value?.channels?.length || 11);
const stickyList = computed(() => data.value?.stickySessions || []);
const cooldownList = computed(() => data.value?.activeCooldowns || []);
const modelList = computed(() => data.value?.byModel || []);
const accountList = computed(() => data.value?.byAccount || []);
const apiKeyList = computed(() => data.value?.byApiKey || []);
const logRows = computed(() => data.value?.recentLogs || []);
const failoverInfo = computed(
  () => data.value?.failoverSummary || { totalFailovers: 0, recoveredFailovers: 0, failedRequests: 0, topErrors: [] }
);
const globalRetryNum = computed(() => Number(inlineSettings.value.maxRetries ?? 3));

const SUB_TABS = computed(() => [
  { id: 'summary', label: '总览与趋势', icon: 'chart', badge: null },
  { id: 'credits', label: '积分消耗与配额', icon: 'gift', badge: ov.value.totalRemainCredits != null ? fmtNum(ov.value.totalRemainCredits) : null },
  { id: 'cache', label: '缓存与粘性', icon: 'key', badge: stickyList.value.length || null },
  { id: 'reliability', label: '重试与冷却', icon: 'shield', badge: cooldownList.value.length || null },
  { id: 'live', label: '实时与流水', icon: 'log', badge: data.value?.recentLogsTotal ?? null },
]);

function switchTab(id) {
  if (!VALID_TABS.includes(id)) return;
  activeTab.value = id;
  if (typeof window !== 'undefined') {
    window.history.replaceState(null, '', `#overview/${id}`);
  }
}

function disposeCharts() {
  trendChart?.dispose();
  dailyChart?.dispose();
  cacheChart?.dispose();
  trendChart = dailyChart = cacheChart = null;
}

function resizeCharts() {
  trendChart?.resize();
  dailyChart?.resize();
  cacheChart?.resize();
}

const CHART_TOOLTIP_STYLE = {
  backgroundColor: '#FFFFFF',
  borderColor: '#E2E8F0',
  borderWidth: 1,
  textStyle: { color: '#0F172A', fontSize: 12 },
  extraCssText: 'box-shadow: 0 8px 24px -6px rgba(15,23,42,0.12); border-radius: 8px;',
};

function renderCharts() {
  if (!data.value) return;
  disposeCharts();
  const R = rt();
  const h24 = data.value.hourly24h || [];
  const d30 = data.value.daily30d || [];

  if (activeTab.value === 'summary') {
    if (trendEl.value) {
      trendChart = R.echartsInit(trendEl.value);
      trendChart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis', ...CHART_TOOLTIP_STYLE },
        legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 0, left: 'center', itemGap: 18 },
        grid: { left: 52, right: 56, top: 46, bottom: 24 },
        xAxis: {
          type: 'category',
          data: h24.map((m) => m.hourKey.slice(11)),
          axisLine: { lineStyle: { color: '#E2E8F0' } },
          axisLabel: { color: '#64748B', fontSize: 11 },
        },
        yAxis: [
          {
            type: 'value',
            name: 'Tokens',
            axisLabel: { color: '#64748B', fontSize: 11 },
            splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
          },
          {
            type: 'value',
            name: '命中率%',
            max: 100,
            axisLabel: { color: '#64748B', fontSize: 11, formatter: '{value}%' },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: '全站总 Tokens',
            type: 'line',
            smooth: true,
            symbolSize: 5,
            areaStyle: {
              color: new R.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: 'rgba(29, 78, 216, 0.16)' },
                { offset: 1, color: 'rgba(29, 78, 216, 0.01)' },
              ]),
            },
            itemStyle: { color: '#1D4ED8' },
            lineStyle: { width: 2.2 },
            data: h24.map((m) => m.totalTokens),
          },
          {
            name: '综合缓存命中率',
            type: 'line',
            yAxisIndex: 1,
            smooth: true,
            symbolSize: 5,
            itemStyle: { color: '#059669' },
            lineStyle: { width: 2 },
            data: h24.map((m) => Math.round((m.cacheHitRate || 0) * 100)),
          },
        ],
      });
    }
    if (dailyEl.value) {
      dailyChart = R.echartsInit(dailyEl.value);
      dailyChart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis', ...CHART_TOOLTIP_STYLE },
        legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 0, left: 'center', itemGap: 18 },
        grid: { left: 52, right: 50, top: 46, bottom: 24 },
        xAxis: {
          type: 'category',
          data: d30.map((m) => m.dayKey.slice(5)),
          axisLine: { lineStyle: { color: '#E2E8F0' } },
          axisLabel: { color: '#64748B', fontSize: 11 },
        },
        yAxis: [
          { type: 'value', name: 'Tokens', axisLabel: { color: '#64748B', fontSize: 11 }, splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } } },
          { type: 'value', name: 'Credits', axisLabel: { color: '#64748B', fontSize: 11 }, splitLine: { show: false } },
        ],
        series: [
          {
            name: '每日全站 Token',
            type: 'bar',
            barMaxWidth: 22,
            itemStyle: { color: '#6D28D9', borderRadius: [4, 4, 0, 0] },
            data: d30.map((m) => m.totalTokens),
          },
          {
            name: '每日积分消耗',
            type: 'line',
            yAxisIndex: 1,
            smooth: true,
            symbolSize: 5,
            itemStyle: { color: '#D97706' },
            lineStyle: { width: 2 },
            data: d30.map((m) => m.creditsCost || 0),
          },
        ],
      });
    }
  } else if (activeTab.value === 'cache' && cacheChartEl.value) {
    cacheChart = R.echartsInit(cacheChartEl.value);
    cacheChart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', ...CHART_TOOLTIP_STYLE },
      legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 0, left: 'center', itemGap: 18 },
      grid: { left: 54, right: 54, top: 46, bottom: 24 },
      xAxis: {
        type: 'category',
        data: h24.map((m) => m.hourKey.slice(11)),
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisLabel: { color: '#64748B', fontSize: 11 },
      },
      yAxis: [
        { type: 'value', name: 'Tokens', axisLabel: { color: '#64748B', fontSize: 11 }, splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } } },
        { type: 'value', name: '粘性%', max: 100, axisLabel: { color: '#64748B', fontSize: 11, formatter: '{value}%' }, splitLine: { show: false } },
      ],
      series: [
        {
          name: '缓存命中节省输入',
          type: 'bar',
          stack: 'cache',
          barMaxWidth: 18,
          itemStyle: { color: '#059669' },
          data: h24.map((m) => m.cachedTokens || 0),
        },
        {
          name: '未缓存实付输入',
          type: 'bar',
          stack: 'cache',
          barMaxWidth: 18,
          itemStyle: { color: '#3B82F6', borderRadius: [4, 4, 0, 0] },
          data: h24.map((m) => m.uncachedInputTokens || 0),
        },
        {
          name: '粘性会话命中率',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 5,
          itemStyle: { color: '#D97706' },
          lineStyle: { width: 2 },
          data: h24.map((m) => Math.round((m.stickyHitRate || 0) * 100)),
        },
      ],
    });
  }
}

async function loadOverview() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const qs = new URLSearchParams();
    qs.set('limit', String(LOG_LIMIT));
    qs.set('offset', String(logOffset.value));
    if (filters.value.channelId) qs.set('channelId', filters.value.channelId);
    if (filters.value.statusGroup) qs.set('statusGroup', filters.value.statusGroup);
    if (filters.value.stickyHit === '1' || filters.value.stickyHit === '0') {
      qs.set('stickyHit', filters.value.stickyHit);
    }
    if (filters.value.onlyErrors) qs.set('onlyErrors', '1');
    if (filters.value.onlyFailover) qs.set('onlyFailover', '1');
    if (filters.value.q.trim()) qs.set('q', filters.value.q.trim());

    const res = await rt().apiFetch(`/api/global/overview?${qs.toString()}`);
    data.value = res;
    inFlightList.value = res.inFlightRequests || [];
    if (res.globalSettings) {
      inlineSettings.value = { ...inlineSettings.value, ...res.globalSettings };
    }
    await nextTick();
    renderCharts();
  } catch (err) {
    errorMsg.value = err?.message || '加载总览数据失败';
    emit('notify', errorMsg.value, 'error');
  } finally {
    loading.value = false;
  }
}

function resetLogQuery() {
  logOffset.value = 0;
  loadOverview();
}

function pageLogs(delta) {
  const nextOff = Math.max(0, logOffset.value + delta * LOG_LIMIT);
  const total = Number(data.value?.recentLogsTotal || 0);
  if (delta > 0 && nextOff >= total) return;
  logOffset.value = nextOff;
  loadOverview();
}

async function refreshInFlight() {
  try {
    const res = await rt().apiFetch('/api/global/in-flight');
    inFlightList.value = res.inFlightRequests || [];
    emit('notify', `已刷新在途请求（当前 ${inFlightList.value.length} 个）`);
  } catch (err) {
    emit('notify', err?.message || '刷新失败', 'error');
  }
}

async function abortInFlight(id) {
  try {
    await rt().apiFetch(`/api/global/in-flight/${encodeURIComponent(id)}/abort`, { method: 'POST', body: '{}' });
    emit('notify', `已强制中止在途请求 ${id}`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '中止失败', 'error');
  }
}

async function syncAllQuotas() {
  if (syncingQuotas.value) return;
  syncingQuotas.value = true;
  try {
    const res = await rt().apiFetch('/api/global/refresh-quotas', {
      method: 'POST',
      body: '{}',
      timeoutMs: 90000,
    });
    emit('notify', `全站官方积分同步完成：成功 ${res.refreshed} / ${res.totalTargets} 个账号${res.failed ? `（失败 ${res.failed} 个）` : ''}`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '同步官方积分失败', 'error');
  } finally {
    syncingQuotas.value = false;
  }
}

async function saveInlineSettings(isRetryPanel) {
  if (savingSettings.value) return;
  savingSettings.value = true;
  try {
    const payload = {
      ...inlineSettings.value,
      applyToAllChannels: !isRetryPanel ? syncStickyToChannels.value : clearRetryOverridesOnSave.value,
      ...(isRetryPanel && clearRetryOverridesOnSave.value ? { applyRetriesOverride: 'clear', applyToAllRoutes: true } : {}),
    };
    const res = await rt().apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    if (res?.settings) {
      inlineSettings.value = { ...inlineSettings.value, ...res.settings };
    }
    emit('notify', isRetryPanel ? '重试、超时与冷却配置已保存并即时生效' : '会话粘性与 Prompt Cache 配置已保存');
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '保存配置失败', 'error');
  } finally {
    savingSettings.value = false;
  }
}

async function evictSticky(stickyKey) {
  try {
    await rt().apiFetch(`/api/global-router/sticky/${encodeURIComponent(stickyKey)}`, { method: 'DELETE' });
    emit('notify', '已驱逐该条粘性会话绑定');
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '驱逐粘性会话失败', 'error');
  }
}

async function clearAllSticky() {
  try {
    const res = await rt().apiFetch('/api/global-router/sticky', { method: 'DELETE' });
    emit('notify', `已清空 ${res.cleared} 条活跃粘性会话`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '清空失败', 'error');
  }
}

async function clearCooldown(accountId, model) {
  try {
    const body = accountId ? { accountId, ...(model ? { model } : {}) } : {};
    const res = await rt().apiFetch('/api/global/cooldowns/clear', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    emit('notify', `已解除冷却 ${res.cleared} 条记录`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '解除冷却失败', 'error');
  }
}

function exportLogs(fmt) {
  const rows = logRows.value;
  if (!rows.length) {
    emit('notify', '当前页无日志可导出');
    return;
  }
  let text = '';
  let mime = 'application/json;charset=utf-8';
  if (fmt === 'json') {
    text = JSON.stringify(rows, null, 2);
  } else {
    mime = 'text/csv;charset=utf-8';
    const keys = Object.keys(rows[0]);
    text = '\uFEFF' + [keys.join(','), ...rows.map((r) => keys.map((k) => `"${r[k] == null ? '' : String(r[k]).replace(/"/g, '""')}"`).join(','))].join('\n');
  }
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `global-requests-${Date.now()}.${fmt}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function clearLogs() {
  const scopeDesc = filters.value.channelId ? `专区 [${filters.value.channelId}] 的` : '全站全部专区的';
  if (!confirm(`确定清空${scopeDesc}请求流水吗？`)) return;
  try {
    const qs = filters.value.channelId ? `?channelId=${encodeURIComponent(filters.value.channelId)}&type=requests` : '?type=requests';
    const res = await rt().apiFetch(`/api/logs${qs}`, { method: 'DELETE' });
    emit('notify', `已清理请求流水 ${res.deletedRequests} 条`);
    logOffset.value = 0;
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '清理失败', 'error');
  }
}

watch(activeTab, async () => {
  await nextTick();
  renderCharts();
});

const onHashChange = () => {
  if (typeof window !== 'undefined' && window.location.hash.startsWith('#overview/')) {
    activeTab.value = parseHashTab();
  }
};

onMounted(() => {
  window.addEventListener('resize', resizeCharts);
  window.addEventListener('hashchange', onHashChange);
  secTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 5000);
  loadOverview();
});

onUnmounted(() => {
  window.removeEventListener('resize', resizeCharts);
  window.removeEventListener('hashchange', onHashChange);
  if (secTimer) clearInterval(secTimer);
  disposeCharts();
});
</script>
