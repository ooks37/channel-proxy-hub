// Protocol watch: passive-traffic fingerprinting + classified incidents + config-package rollback.
// Safety boundary: only known, config-layer, reversible changes may auto-apply (handled by
// DisguiseWatchManager autoDeploy for client versions / UA / header overrides). Auth flow,
// signature algorithm/field-set, encryption and breaking parse changes NEVER auto-apply here;
// they become pending-repair incidents for a human. Baselines store structure only, no secrets.
import crypto from 'node:crypto';
import { verifyRelease } from './release-verification.js';
import { BUILTIN_CLIENT_CATALOG } from './protocol-sync-manager.js';
import { getClientVersionSnapshot, setDynamicClientVersion } from './version-sync.js';
import { ACTIVITY_ENDPOINT_CATALOG, allEndpointStates, endpointStateFor, probeEndpoint, rollbackEndpoint, saveEndpointConfig, switchEndpoint, syncActivityEndpointCache } from './activity-endpoints.js';

const CONFIG_KEY = 'protocol_watch_config_v1';
const STATE_KEY = 'protocol_watch_state_v1';
const VALID_INTERVALS = new Set([15, 30, 60, 120, 360, 720, 1440]);
const AUDIT_LIMIT = 200;
const HISTORY_LIMIT = 60;

export const CATEGORY_LABELS = {
  version_lag: '版本落后',
  auth_expired: '鉴权过期',
  signature_changed: '上游校验方式变化',
  structure_changed: '接口结构变化',
  upstream_down: '上游宕机',
  rate_limited: '上游限流',
  endpoint_gone: '领取/活动地址失效',
  unknown: '未知异常',
};
const MANUAL_CATEGORIES = new Set(['signature_changed', 'structure_changed']);
const SUGGESTIONS = {
  endpoint_gone: '配置层：有备用地址时自动切换并记录可回滚；没有备用地址时人工填新地址，不要编造域名。',
  version_lag: '配置层：可自动热部署新版本号/UA，部署后观察成功率，异常自动回滚。',
  auth_expired: '先走正规续期/重新登录；续期仍失败再人工检查鉴权流程，不要自动改鉴权代码。',
  signature_changed: '人工处理：对比新版客户端签名算法与字段集合，改代码后小流量验证，不要自动适配。',
  structure_changed: '人工处理：对比响应字段路径 diff，确认解析兼容性后再改适配层。',
  upstream_down: '不改配置：等待上游恢复或切备用通道，恢复后自动解除。',
  rate_limited: '不改配置：退避熔断、降低并发，勿轮换指纹绕过限流。',
  unknown: '人工看证据：错误样本已脱敏记录，确认分类后再决定。',
};

function parse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
function hashOf(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}
function redact(msg) {
  return String(msg || '')
    .replace(/(Bearer|token|api[_-]?key|password|secret|cookie|authorization)[=: ]+[^\s,;]+/gi, '$1=[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .slice(0, 220);
}

export function classifyFailure(statusCode, errorMsg) {
  const s = Number(statusCode || 0);
  const m = String(errorMsg || '').toLowerCase();
  if (s === 429 || /rate.?limit|too many requests|限流|频繁/.test(m)) return 'rate_limited';
  if (/sign(ature)?|hmac|nonce|timestamp.*(invalid|expired|mismatch)|签名|校验失败|invalid[_ ]?sign/.test(m)) return 'signature_changed';
  if (s === 401 || s === 403 || /unauthor|forbidden|token.*(expired|invalid)|login.*expired|鉴权|未登录|登录.*过期|凭证/.test(m)) return 'auth_expired';
  if (/cannot read|undefined is not|unexpected token|json.*parse|parse.*error|missing field|字段|结构|schema|invalid response format/.test(m)) return 'structure_changed';
  if (s >= 500 || s === 0 || /timeout|timed out|econn|network|fetch failed|502|503|504|上游.*(不可用|异常)/.test(m)) return 'upstream_down';
  if (/version.*(outdated|too old|upgrade)|版本.*(过低|落后|升级)|please update|client.*outdated/.test(m)) return 'version_lag';
  if (/\bmodel(?:_not_found|\s+is\s+not\s+found|\s+not\s+found)|no\s+such\s+model|模型不存在/.test(m)) return 'unknown';
  if (s === 404 || s === 410 || /not found|enotfound|getaddrinfo|dns|no such host|路径不存在|地址失效/.test(m)) return 'endpoint_gone';
  return 'unknown';
}

// Activity (claim/checkin/quota) failures: message-only classification.
// "未开窗/已领取/无可领/需网页排队/防封止损" is a normal outcome, never an incident.
export function classifyActivityFailure(message) {
  const m = String(message || '').toLowerCase();
  if (/已领取|已签到|already|未开窗|未开放|没有可领|无可领|未检测到可领取|not deployed|notdeployed|活动未开始|已结束|no plan|暂无|link the web queue record|free ?套餐|无需签到|按防封策略|\b9074\b|free_reward_rejected|ineligible/.test(m)) return null;
  if (/401|403|unauthor|unauthenticated|登录态已过期|登录态已失效|请先登录|iam authentication|authorization[^\n]{0,40}failed/.test(m)) return 'auth_expired';
  if (/404|410|not found|enotfound|getaddrinfo|dns|no such host|路径不存在|地址失效|endpoint.*gone/.test(m)) return 'endpoint_gone';
  return classifyFailure(0, message) === 'unknown' && /失败|error|exception|异常/.test(m) ? 'unknown' : classifyFailure(0, message);
}

export class ProtocolWatchManager {
  constructor(deps = {}) {
    this.db = deps.db || null;
    this.notifier = deps.notifier || null;
    this.getSettings = typeof deps.getSettings === 'function' ? deps.getSettings : null;
    this.onRollbackVersion = typeof deps.onRollbackVersion === 'function' ? deps.onRollbackVersion : null;
    this.getOverridesSnapshot = typeof deps.getOverridesSnapshot === 'function' ? deps.getOverridesSnapshot : null;
    this.onRollbackOverrides = typeof deps.onRollbackOverrides === 'function' ? deps.onRollbackOverrides : null;
    this.onAutoRollback = typeof deps.onAutoRollback === 'function' ? deps.onAutoRollback : null;
    this.onReverifyRelease = typeof deps.onReverifyRelease === 'function' ? deps.onReverifyRelease : null;
    this.withReleaseTransaction = deps.withReleaseTransaction || ((_key, fn) => fn());
    this.activeChannelIds = Array.isArray(deps.activeChannelIds) && deps.activeChannelIds.length > 0
      ? new Set(deps.activeChannelIds)
      : null;
    this._revision = 0;
    this._timer = null;
    this._nextRunAt = null;
    this._running = false;
    if (this.db) {
      try { syncActivityEndpointCache(this.db); } catch { /* ignore */ }
    }
  }

  isAlertOnly() {
    return Boolean(this._readConfig().alertOnly);
  }

  _readConfig() {
    const defaults = { enabled: true, intervalMin: 60, alertOnly: false, autoRollback: true, windowHours: 24 };
    const paused = { ...defaults, enabled: false, alertOnly: true, autoRollback: false };
    try {
      const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(CONFIG_KEY);
      const p = parse(row?.value, null);
      if (!row) return defaults;
      if (!p || typeof p !== 'object' || Array.isArray(p) || ['enabled', 'autoRollback', 'alertOnly'].some(k => k in p && typeof p[k] !== 'boolean')) return paused;
      return {
        enabled: p.enabled !== false,
        intervalMin: VALID_INTERVALS.has(Number(p.intervalMin)) ? Number(p.intervalMin) : 60,
        alertOnly: Boolean(p.alertOnly),
        autoRollback: p.autoRollback !== false,
        windowHours: [6, 12, 24, 72].includes(Number(p.windowHours)) ? Number(p.windowHours) : 24,
      };
    } catch { return paused; }
  }

  _readState() {
    const fb = {
      lastCheckAt: null, summary: null, channels: {}, baselines: {}, candidates: {},
      observations: {}, incidents: [], audit: [], history: [],
      configPackage: null, previousConfigPackage: null, rollbackCooldownUntil: null,
    };
    try {
      const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(STATE_KEY);
      const p = parse(row?.value, null);
      if (!row) return fb;
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('协议巡检状态损坏，已停止写入');
      return { ...fb, ...p,
        channels: p.channels || {}, baselines: p.baselines || {}, candidates: p.candidates || {},
        observations: p.observations || {}, incidents: Array.isArray(p.incidents) ? p.incidents : [],
        audit: Array.isArray(p.audit) ? p.audit.slice(0, AUDIT_LIMIT) : [],
        history: Array.isArray(p.history) ? p.history.slice(0, HISTORY_LIMIT) : [] };
    } catch (err) { throw new Error('协议巡检状态不可读，已停止写入', { cause: err }); }
  }

  _save(state) {
    state.audit = (state.audit || []).slice(0, AUDIT_LIMIT);
    state.history = (state.history || []).slice(0, HISTORY_LIMIT);
    try {
      this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(STATE_KEY, JSON.stringify(state));
      this._revision++;
    } catch (err) { console.error('[protocol-watch] persist failed:', err?.message || err); throw err; }
  }

  _audit(state, entry) {
    state.audit.unshift({ at: new Date().toISOString(), ...entry });
    state.audit = state.audit.slice(0, AUDIT_LIMIT);
  }

  webhookConfigured() {
    try {
      const gs = this.getSettings?.() || {};
      return Boolean(gs.alertWebhookEnabled && String(gs.alertWebhookUrl || '').trim());
    } catch { return false; }
  }

  reviewFor(key) {
    // Read the durable incident directly: unreadable state must not unlock a deployment.
    const raw = this.db?.prepare('SELECT value FROM app_meta WHERE key=?').get(STATE_KEY)?.value;
    if (!raw) return null;
    const inc = JSON.parse(raw).incidents?.find(i => ['disguise', 'release'].includes(i.scope) && i.status === 'open' &&
      (i.evidence?.key === key || i.id.startsWith(`disguise-breaking:${key}@`)));
    return inc ? { id: inc.id, version: inc.evidence?.to || inc.id.split('@').pop() } : null;
  }

  getStatus() {
    const config = this._readConfig();
    const state = this._readState();
    // Per-release rollback material is private; do not expose it through the status API.
    for (const r of state.releases || []) delete r.restorePoint;
    const open = state.incidents.filter((i) => i.status === 'open');
    const manual = open.filter((i) => i.needsManual);
    const hasObservations = Boolean(state.summary?.totalRequests || state.activitySummary?.total || state.lastCheckAt);
    const health = manual.length ? 'red' : open.length ? 'yellow' : !hasObservations ? 'unknown' : 'green';
    const gs = (() => { try { return this.getSettings?.() || {}; } catch { return {}; } })();
    const webhookConfigured = this.webhookConfigured();
    const webhookWarning = (gs.alertWebhookEnabled && !webhookConfigured)
      ? '已开启 Webhook 通知但未填写有效地址，请补全或关闭通知开关。'
      : null;
    return {
      ok: true, config, running: this._running, nextRunAt: this._nextRunAt,
      webhookConfigured,
      webhookWarning,
      layers: {
        usable: { health, lastCheckAt: state.lastCheckAt, summary: state.summary, channels: state.channels },
        autoActions: {
          alertOnly: config.alertOnly, autoRollback: config.autoRollback,
          configPackage: state.configPackage, previousConfigPackage: state.previousConfigPackage,
          recentAudit: state.audit.slice(0, 12),
        },
        needsHuman: open,
        activity: {
          summary: state.activitySummary || null,
          activities: state.activities || {},
          incidents: open.filter((i) => i.scope === 'activity'),
          coverage: allEndpointStates(this.db),
        },
      },
      state,
    };
  }

  saveEndpointConfig(channelId, patch) { return saveEndpointConfig(this.db, channelId, patch); }

  saveConfig(patch = {}) {
    const next = { ...this._readConfig() };
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.alertOnly !== undefined) next.alertOnly = Boolean(patch.alertOnly);
    if (patch.autoRollback !== undefined) next.autoRollback = Boolean(patch.autoRollback);
    if (patch.intervalMin !== undefined) {
      const n = Number(patch.intervalMin);
      if (!VALID_INTERVALS.has(n)) throw new Error(`巡检周期仅支持 ${[...VALID_INTERVALS].join(' / ')} 分钟`);
      next.intervalMin = n;
    }
    if (patch.windowHours !== undefined) next.windowHours = [6, 12, 24, 72].includes(Number(patch.windowHours)) ? Number(patch.windowHours) : 24;
    this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(CONFIG_KEY, JSON.stringify(next));
    this.startSchedule();
    return { config: next };
  }

  startSchedule() {
    this.stopSchedule();
    const cfg = this._readConfig();
    if (!cfg.enabled) return;
    const gen = (this._gen = (this._gen || 0) + 1);
    const schedule = (delay) => {
      this._nextRunAt = Date.now() + delay;
      this._timer = setTimeout(async () => {
        try { await this.runCheck({ trigger: 'scheduled' }); } catch { /* recorded in state */ }
        if (gen !== this._gen) return;
        const c = this._readConfig();
        if (c.enabled) schedule(c.intervalMin * 60_000 + Math.floor(Math.random() * 120_000));
        else this._nextRunAt = null;
      }, delay);
      this._timer.unref?.();
    };
    // Stagger after disguise-watch boot check to avoid upstream bursts.
    schedule(90_000 + Math.floor(Math.random() * 60_000));
  }

  stopSchedule() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._nextRunAt = null;
  }

  snapshotConfigPackage(state, label = 'snapshot') {
    const snap = getClientVersionSnapshot();
    const versions = Object.fromEntries(Object.entries(snap.clients || {}).map(([k, v]) => [k, v.activeVersion]));
    const overrides = this.getOverridesSnapshot ? this.getOverridesSnapshot() : null;
    const pkg = { id: hashOf({ versions, overrides }), label, versions, ...(overrides ? { overrides } : {}), at: new Date().toISOString() };
    if (state.configPackage && state.configPackage.id !== pkg.id) {
      state.previousConfigPackage = state.configPackage;
    }
    state.configPackage = pkg;
    this._audit(state, { type: 'config-package', action: label, packageId: pkg.id });
    return pkg;
  }

  recordDeploySnapshot(label = 'auto-deploy') {
    try {
      const st = this._readState();
      const pre = st.configPackage;
      const pkg = this.snapshotConfigPackage(st, label);
      if (label.startsWith('post-deploy:')) {
        const key = label.slice('post-deploy:'.length).split('@')[0];
        const matched = pre?.label === `pre-deploy:${key}` && pre.versions?.[key] && pkg.versions[key] === label.split('@')[1];
        const before = matched ? pre.overrides?.[key] : null;
        const after = pkg.overrides?.[key];
        pkg.change = { key, from: matched ? pre.versions[key] : null, to: pkg.versions[key],
          userAgentChanged: (before?.userAgent || '') !== (after?.userAgent || ''),
          headerKeys: [...new Set([...Object.keys(before?.headers || {}), ...Object.keys(after?.headers || {})])]
            .filter(k => before?.headers?.[k] !== after?.headers?.[k]),
          removeHeaders: Array.isArray(after?.removeHeaders) ? after.removeHeaders : [],
          runtimeKeys: [...new Set([...Object.keys(before?.runtimeVersions || {}), ...Object.keys(after?.runtimeVersions || {})])]
            .filter(k => before?.runtimeVersions?.[k] !== after?.runtimeVersions?.[k]),
          pathRewritesCount: Array.isArray(after?.pathRewrites) ? after.pathRewrites.length : 0,
          queryParamKeys: Object.keys(after?.queryParams || {}),
          bodyDefaultKeys: Object.keys(after?.bodyDefaults || {}) };
        st.verification = verifyRelease(this.db, pkg);
        // Persist only this client's previous value. Never replay unrelated settings.
        const restorePoint = matched && pre.overrides && pkg.overrides && pre.id !== pkg.id ? {
          version: pre.versions[key], override: before ?? null, expected: hashOf(after ?? null),
        } : null;
        const older = st.releases || [];
        for (const r of older) {
          if (r.change?.key === key && !r.closedAt) r.closedAt = pkg.at;
          if (r.closedAt) delete r.restorePoint;
        }
        st.releases = [{ id: pkg.id, label, at: pkg.at, change: pkg.change, result: st.verification, restorePoint },
          ...older.filter(r => !r.closedAt), ...older.filter(r => r.closedAt)].slice(0, 48);
      }
      this._save(st);
      return pkg;
    } catch {
      return null;
    }
  }

  recordReleaseCanary(key, version, canary) {
    if (!key || !version || !canary) return false;
    try {
      const st = this._readState();
      const targetLabel = `post-deploy:${key}@${version}`;
      let updated = false;
      for (const r of st.releases || []) {
        if (r.label === targetLabel && !r.closedAt) {
          r.canary = { status: canary.status, summary: canary.summary || '', at: canary.at || new Date().toISOString() };
          updated = true;
          break;
        }
      }
      if (st.configPackage?.label === targetLabel) {
        st.configPackage.canary = { status: canary.status, summary: canary.summary || '', at: canary.at || new Date().toISOString() };
        if (st.verification) st.verification.canary = st.configPackage.canary;
        updated = true;
      }
      if (updated) {
        this._audit(st, { type: 'release-canary', key, version, status: canary.status });
        this._save(st);
      }
      return updated;
    } catch {
      return false;
    }
  }

  reportExternalIncident({ id, scope = 'disguise', channelId, activityId = null, category = 'structure_changed', label, suggestion, evidence = {}, needsManual = true } = {}) {
    if (!id || !channelId) return null;
    const state = this._readState();
    const nowIso = new Date().toISOString();
    const existing = state.incidents.find((i) => i.id === id && i.status === 'open');
    const incident = existing || {
      id,
      scope,
      channelId,
      ...(activityId ? { activityId } : {}),
      category,
      label: label || CATEGORY_LABELS[category] || category,
      needsManual: Boolean(needsManual),
      autoAction: 'blocked-manual-review',
      suggestion: suggestion || SUGGESTIONS[category] || '检测到高风险或接口变更，已拦截自动热部署，请人工审核后再升级。',
      status: 'open',
      firstSeenAt: nowIso,
    };
    incident.lastSeenAt = nowIso;
    incident.evidence = evidence;
    if (!existing) {
      state.incidents.unshift(incident);
      this._audit(state, { type: 'external-incident-open', id, channelId, category });
      void this.notifier?.notify({
        event: 'protocol_watch_incident',
        level: 'critical',
        targetId: channelId,
        title: `[伪装升级拦截] ${channelId} 检测到高风险/接口变更`,
        message: `${incident.label}：${incident.suggestion}`,
        details: { id, channelId, category, evidence },
      }, { dedupeKey: `protocol-watch:${id}`, dedupeMs: 6 * 3600_000 });
    }
    this._save(state);
    return incident;
  }

  rollbackRelease(state, release, reason) {
    // Stage metadata separately so a failed commit leaves the in-flight patrol untouched.
    const draft = structuredClone(state);
    const target = draft.releases.find(r => r.id === release.id && r.at === release.at && r.label === release.label);
    const result = this.withReleaseTransaction(release.change.key, () => {
      const receipt = this._restoreRelease(draft, target, reason);
      if (receipt.rolledBack) this._save(draft);
      return receipt;
    });
    if (result.rolledBack) {
      Object.assign(state, { configPackage: draft.configPackage, previousConfigPackage: null,
        verification: draft.verification, audit: draft.audit });
      Object.assign(release, target);
      delete release.restorePoint;
    }
    return result;
  }

  _restoreRelease(state, release, reason) {
    const key = release.change.key;
    const point = release.restorePoint;
    const live = getClientVersionSnapshot().clients;
    const overrides = this.getOverridesSnapshot?.();
    if (!point || release.closedAt || !overrides || !this.onRollbackOverrides ||
        live[key]?.activeVersion !== release.change.to || hashOf(overrides[key] ?? null) !== point.expected) {
      return { rolledBack: false, reason: 'configuration-changed' };
    }
    if (point.override) overrides[key] = point.override;
    else delete overrides[key];
    this.onRollbackOverrides(overrides, key);
    if (hashOf(this.getOverridesSnapshot()) !== hashOf(overrides) ||
        !setDynamicClientVersion(key, point.version, { allowDowngrade: true }).accepted) {
      throw new Error('单客户端配置恢复验收失败');
    }
    const restored = getClientVersionSnapshot().clients;
    if (Object.keys(live).some(k => restored[k]?.activeVersion !== (k === key ? point.version : live[k].activeVersion))) {
      throw new Error('单客户端版本恢复验收失败');
    }
    release.closedAt = new Date().toISOString();
    release.result = { ...release.result, status: 'rolled-back' };
    delete release.restorePoint;
    if (state.configPackage?.id === release.id && state.configPackage.at === release.at) state.verification = release.result;
    // Old global snapshots could resurrect the failed release. Other clients retain their own points.
    this.snapshotConfigPackage(state, `restored:${key}`);
    state.previousConfigPackage = null;
    this._audit(state, { type: 'rollback', key, reason, packageId: release.id, applied: [key] });
    return { rolledBack: true, key, applied: [key] };
  }

  isAcceptedRelease(key, version) {
    const release = this._readState().releases?.find(r => r.change?.key === key);
    return release?.change?.to === version && release.result?.status === 'healthy' &&
      release.result?.expired === true && !this.reviewFor(key);
  }

  rollbackCanary(key, version) {
    const state = this._readState();
    const release = state.releases?.find(r => !r.closedAt && r.label === `post-deploy:${key}@${version}`);
    if (!release) return { rolledBack: false, reason: 'snapshot-mismatch' };
    return this.rollbackRelease(state, release, 'canary');
  }

  rollbackConfigPackage(state, reason = 'manual') {
    const prev = state.previousConfigPackage;
    if (!prev?.versions) throw new Error('没有可回滚的上一版配置包');
    let overridesRestored = null;
    if (prev.overrides && this.onRollbackOverrides) {
      overridesRestored = this.onRollbackOverrides(prev.overrides);
      if (this.getOverridesSnapshot && hashOf(this.getOverridesSnapshot()) !== hashOf(prev.overrides)) {
        throw new Error('回滚后配置与快照不一致，请人工核对');
      }
    }
    const applied = [];
    for (const [key, version] of Object.entries(prev.versions)) {
      const res = setDynamicClientVersion(key, version, { allowDowngrade: true });
      if (res?.accepted) {
        applied.push(key);
        // Only persist via onRollbackVersion when legacy snapshots lack an overrides map
        if (!prev.overrides) {
          this.onRollbackVersion?.(key, version);
        }
      }
    }
    const snapshot = getClientVersionSnapshot();
    if (applied.length !== Object.keys(prev.versions).length || Object.entries(prev.versions).some(([key, v]) => snapshot.clients[key]?.activeVersion !== v)) {
      throw new Error('回滚版本验收失败');
    }
    const cur = state.configPackage;
    state.configPackage = prev;
    state.previousConfigPackage = cur;
    state.verification = { ...state.verification, status: 'rolled-back', restoredPackageId: prev.id };
    for (const r of state.releases || []) {
      if (r.id === cur?.id && r.at === cur.at) { r.closedAt = new Date().toISOString(); r.result = state.verification; }
    }
    state.rollbackCooldownUntil = Date.now() + 6 * 3600_000;
    this._audit(state, { type: 'rollback', reason, packageId: prev.id, applied, ...(overridesRestored ? { overridesRestored } : {}) });
    return { rolledBackTo: prev.id, applied, overridesRestored };
  }

  async runCheck(opts = {}) {
    if (this._running) return { ok: false, skipped: 'running' };
    this._running = true;
    try {
      const cfg = this._readConfig();
      const state = this._readState();
      const initialState = this._revision;
      const since = Date.now() - cfg.windowHours * 3600_000;
      let rows = [];
      try {
        rows = this.db?.prepare?.(
          `SELECT channel_id, status_code, error_msg, created_at FROM channel_request_logs
           WHERE created_at >= ? AND COALESCE(is_test,0) = 0 ORDER BY created_at DESC LIMIT 20000`,
        )?.all(since) || [];
      } catch { rows = []; }

      const byChannel = {};
      for (const r of rows) {
        const ch = String(r.channel_id || 'unknown');
        if (this.activeChannelIds && !this.activeChannelIds.has(ch)) continue;
        const c = byChannel[ch] || (byChannel[ch] = { total: 0, ok: 0, categories: {}, statusClasses: {}, sample: null });
        c.total++;
        const sc = Number(r.status_code || 0);
        const cls = sc ? `${Math.floor(sc / 100)}xx` : 'none';
        c.statusClasses[cls] = (c.statusClasses[cls] || 0) + 1;
        if (sc >= 200 && sc < 300) c.ok++;
        else {
          const cat = classifyFailure(sc, r.error_msg);
          c.categories[cat] = (c.categories[cat] || 0) + 1;
          if (!c.sample && r.error_msg) c.sample = redact(r.error_msg);
        }
      }

      const nowIso = new Date().toISOString();
      const channels = {};
      let totalReq = 0, totalOk = 0;
      for (const [ch, c] of Object.entries(byChannel)) {
        totalReq += c.total; totalOk += c.ok;
        const successRate = c.total ? c.ok / c.total : null;
        const failures = c.total - c.ok;
        const [dominant, dominantCount] = Object.entries(c.categories).sort((a, b) => b[1] - a[1])[0] || [null, 0];
        // Structure-only fingerprint: status classes + failure categories + success bucket. No secrets.
        const structure = {
          statusClasses: Object.keys(c.statusClasses).sort(),
          categories: Object.keys(c.categories).sort(),
          successBucket: successRate == null ? 'none' : successRate >= 0.9 ? 'high' : successRate >= 0.6 ? 'mid' : 'low',
        };
        const fingerprint = hashOf({ ch, ...structure });
        const healthy = c.total >= 3 && successRate >= 0.8;
        if (healthy) {
          const cand = state.candidates[ch];
          if (cand?.fingerprint === fingerprint) {
            state.baselines[ch] = { fingerprint, structure, at: nowIso };
          } else {
            state.candidates[ch] = { fingerprint, structure, seen: 1, at: nowIso };
          }
          if (state.candidates[ch]?.fingerprint === fingerprint && state.baselines[ch]?.fingerprint === fingerprint) {
            delete state.candidates[ch];
          }
        }
        const problem = failures >= 3 && dominant && dominantCount >= Math.max(3, failures * 0.5) && successRate < 0.8
          ? dominant : null;
        const obs = (state.observations[ch] || []).slice(-2);
        obs.push(problem);
        state.observations[ch] = obs;
        const hits = problem ? obs.filter((x) => x === problem).length : 0;
        channels[ch] = {
          total: c.total, ok: c.ok, failures,
          successRate: successRate == null ? null : Math.round(successRate * 1000) / 1000,
          categories: c.categories, dominantCategory: problem,
          fingerprint, baselineFingerprint: state.baselines[ch]?.fingerprint || null,
          fingerprintChanged: Boolean(state.baselines[ch] && state.baselines[ch].fingerprint !== fingerprint && !healthy),
          status: c.total < 3 ? 'no-traffic' : healthy ? 'healthy' : problem ? 'problem' : 'degraded',
          sample: problem ? c.sample : null,
        };
        if (problem && hits >= 2) {
          const id = `${ch}:${problem}`;
          const existing = state.incidents.find((i) => i.id === id && i.status === 'open');
          const incident = existing || {
            id, channelId: ch, category: problem, label: CATEGORY_LABELS[problem] || problem,
            needsManual: MANUAL_CATEGORIES.has(problem) || problem === 'unknown',
            autoAction: MANUAL_CATEGORIES.has(problem) ? 'none-manual-only'
              : problem === 'version_lag' ? 'config-auto-deploy' : 'alert-and-wait',
            suggestion: SUGGESTIONS[problem], status: 'open', firstSeenAt: nowIso,
          };
          incident.lastSeenAt = nowIso;
          incident.evidence = { total: c.total, failures, dominantCount, successRate: channels[ch].successRate, sample: c.sample, fingerprint };
          if (!existing) {
            state.incidents.unshift(incident);
            this._audit(state, { type: 'incident-open', channelId: ch, category: problem });
            void this.notifier?.notify({
              event: 'protocol_watch_incident', level: incident.needsManual ? 'critical' : 'warn',
              targetId: ch,
              title: `[上游接口状态] ${ch} 疑似${incident.label}`,
              message: `${ch} 近${cfg.windowHours}小时 ${c.total} 次请求失败 ${failures} 次，主因分类：${incident.label}。${incident.suggestion}`,
              details: { channelId: ch, category: problem, evidence: incident.evidence },
            }, { dedupeKey: `protocol-watch:${id}`, dedupeMs: 6 * 3600_000 });
          }
        }
        if (healthy) {
          for (const inc of state.incidents) {
            if (inc.scope !== 'activity' && inc.scope !== 'disguise' && inc.scope !== 'release' && inc.channelId === ch && inc.status === 'open' && !inc.needsManual) {
              inc.status = 'resolved'; inc.resolvedAt = nowIso;
              this._audit(state, { type: 'incident-resolved', channelId: ch, category: inc.category });
            }
          }
        }
      }
      // Auto-resolve stale non-manual channel incidents when the channel has zero failures in the current window
      // and the last seen failure is older than the observation window (prevents ghost incidents on idle channels).
      for (const inc of state.incidents) {
        if (!inc.scope && inc.status === 'open' && !inc.needsManual) {
          const chState = channels[inc.channelId];
          const lastAt = Date.parse(inc.lastSeenAt || inc.firstSeenAt || '');
          const staleWindow = Number.isFinite(lastAt) && (Date.now() - lastAt >= cfg.windowHours * 3600_000);
          if ((!chState && staleWindow) || (chState && chState.failures === 0 && staleWindow)) {
            inc.status = 'resolved';
            inc.resolvedAt = nowIso;
            this._audit(state, { type: 'incident-resolved', channelId: inc.channelId, category: inc.category, note: 'window-clear-no-recurrence' });
          }
        }
      }

      // ── Activity coverage: claim/checkin/quota for EVERY channel ──
      // Reads channel_activity_logs (7d window for multi-day rule). Address-gone
      // needs >=2 accounts or >=2 Beijing days, else it is just 未开窗 noise.
      const actSince = Date.now() - 7 * 24 * 3600_000;
      const disabledAccountIds = new Set();
      const knownAccounts = new Set();
      const channelAccountStats = new Map();
      try {
        const accRows = this.db?.prepare?.('SELECT id, channel_id, enabled FROM channel_accounts')?.all() || [];
        for (const ar of accRows) {
          const cid = String(ar.channel_id || '');
          knownAccounts.add(`${cid}:${ar.id}`);
          const stAcc = channelAccountStats.get(cid) || { total: 0, enabled: 0 };
          stAcc.total++;
          if (Number(ar.enabled) === 1) stAcc.enabled++;
          else disabledAccountIds.add(String(ar.id));
          channelAccountStats.set(cid, stAcc);
        }
      } catch { /* ignore if table absent in minimal unit tests */ }
      let actRows = [];
      let activityReadOk = true;
      try {
        actRows = this.db?.prepare?.(
          `SELECT channel_id, account_id, activity_id, activity_name, success, already_completed, message, created_at
           FROM channel_activity_logs WHERE created_at >= ?
             AND COALESCE(reward_summary,'') NOT IN ('网页态跳过','无活动')
             AND COALESCE(message,'') NOT LIKE '%今日暂无新入账福利%'
             AND COALESCE(message,'') NOT LIKE '%暂无可领取的签到活动%'
             AND COALESCE(message,'') NOT LIKE '%未检测到可领取的签到活动%'
             AND CASE WHEN json_valid(raw_detail_json) THEN COALESCE(json_extract(raw_detail_json,'$.skipped'),0) ELSE 0 END != 1
           ORDER BY created_at DESC, id DESC LIMIT 30000`,
        )?.all(actSince) || [];
      } catch { activityReadOk = false; }
      const byAct = {};
      const recent24hCutoff = Date.now() - 24 * 3600_000;
      for (const r of actRows) {
        const rowCh = String(r.channel_id || '');
        if (this.activeChannelIds && !this.activeChannelIds.has(rowCh)) continue;
        const accIdStr = String(r.account_id || '');
        const chStat = channelAccountStats.get(rowCh);
        // Ignore stale failure logs from accounts that have already been disabled (prevents ghost incidents)
        if (accIdStr && (disabledAccountIds.has(accIdStr) || (chStat && !knownAccounts.has(`${r.channel_id}:${accIdStr}`)))) continue;
        if (chStat && chStat.total > 0 && chStat.enabled === 0) continue;
        const key = `${r.channel_id}:${r.activity_id}`;
        const a = byAct[key] || (byAct[key] = {
          channelId: String(r.channel_id), activityId: String(r.activity_id),
          activityName: r.activity_name || r.activity_id, total: 0, ok: 0,
          recentOkStreak: 0, streakBroken: false, latestByAccount: new Map(), latestCatByAccount: new Map(),
          failedAccounts: new Set(), failedDays: new Set(),
          categories: {}, recent24hCategories: {}, accounts: new Set(), days: new Set(), sample: null,
        });
        a.total++;
        a.accounts.add(String(r.account_id || ''));
        a.days.add(new Date(Number(r.created_at) + 8 * 3600_000).toISOString().slice(0, 10));
        const rowCat = (r.success || r.already_completed) ? null : classifyActivityFailure(r.message);
        if (!a.latestByAccount.has(accIdStr)) {
          a.latestByAccount.set(accIdStr, Boolean(r.success || r.already_completed || !rowCat));
          a.latestCatByAccount.set(accIdStr, rowCat);
        }
        if (r.success || r.already_completed) {
          a.ok++;
          if (!a.streakBroken) a.recentOkStreak++;
        }
        else {
          const cat = rowCat;
          if (cat) {
            a.streakBroken = true;
            a.failedAccounts.add(accIdStr);
            a.failedDays.add(new Date(Number(r.created_at) + 8 * 3600000).toISOString().slice(0,10));
            a.categories[cat] = (a.categories[cat] || 0) + 1;
            if (Number(r.created_at) >= recent24hCutoff) {
              a.recent24hCategories[cat] = (a.recent24hCategories[cat] || 0) + 1;
            }
            if (!a.sample && r.message) a.sample = redact(r.message);
          } else {
            a.ok++; // normal no-claim outcome
            if (!a.streakBroken) a.recentOkStreak++;
          }
        }
      }
      const activities = {};
      let actTotal = 0, actOk = 0;
      const TRANSIENT_ACT_CATS = new Set(['upstream_down', 'rate_limited']);
      for (const [key, a] of Object.entries(byAct)) {
        actTotal += a.total; actOk += a.ok;
        const failures = a.total - a.ok;
        const rate = a.total ? a.ok / a.total : null;
        const [dominant, dominantCount] = Object.entries(a.categories).sort((x, y) => y[1] - x[1])[0] || [null, 0];
        // If the most recent >=2 consecutive runs all succeeded, the activity has already recovered
        // (do not let 2-6 day old pre-fix failure logs keep re-opening a resolved incident).
        const pendingAccounts = [...a.latestByAccount.values()].filter(ok => !ok).length;
        const tracked = channelAccountStats.has(a.channelId);
        const recentlyRecovered = a.recentOkStreak >= 2 && (!tracked || !pendingAccounts);
        const latestCategories = [...new Set([...a.latestCatByAccount.values()].filter(Boolean))];
        let problem = !recentlyRecovered && failures >= 3 && dominant && dominantCount >= Math.max(3, failures * 0.5) && rate < 0.8 ? dominant : null;
        if (problem === 'endpoint_gone' && a.failedAccounts.size < 2 && a.failedDays.size < 2) problem = null;
        if (problem && TRANSIENT_ACT_CATS.has(problem)) {
          const recentHits = Number(a.recent24hCategories[problem] || 0);
          if (recentHits === 0 || !latestCategories.includes(problem)) problem = null;
        }
        const obsKey = `act:${key}`;
        const obs = (state.observations[obsKey] || []).slice(-2);
        obs.push(problem); state.observations[obsKey] = obs;
        const hits = problem ? obs.filter((x) => x === problem).length : 0;
        const healthy = recentlyRecovered || (a.total >= 3 && rate >= 0.8 && !pendingAccounts);
        activities[key] = {
          channelId: a.channelId, activityId: a.activityId, activityName: a.activityName,
          total: a.total, ok: a.ok, failures, pendingAccounts, accounts: a.accounts.size, days: a.days.size,
          successRate: rate == null ? null : Math.round(rate * 1000) / 1000,
          categories: a.categories, recent24hCategories: a.recent24hCategories, latestCategories,
          dominantCategory: problem,
          status: a.total < 3 ? 'no-traffic' : healthy ? 'healthy' : problem ? 'problem' : 'degraded',
          sample: problem ? a.sample : null,
          endpoint: endpointStateFor(this.db, a.channelId),
        };
        if (problem && hits >= 2) {
          const id = `activity:${key}:${problem}`;
          const existing = state.incidents.find((i) => i.id === id && i.status === 'open');
          const ep = endpointStateFor(this.db, a.channelId);
          const canAutoSwitch = problem === 'endpoint_gone' && ep.autoSwitchReady && !cfg.alertOnly;
          const incident = existing || {
            id, scope: 'activity', channelId: a.channelId, activityId: a.activityId,
            category: problem, label: CATEGORY_LABELS[problem] || problem,
            needsManual: MANUAL_CATEGORIES.has(problem) || problem === 'unknown' || (problem === 'endpoint_gone' && !ep.autoSwitchReady),
            autoAction: canAutoSwitch ? 'endpoint-auto-switch' : MANUAL_CATEGORIES.has(problem) ? 'none-manual-only' : 'alert-and-wait',
            suggestion: SUGGESTIONS[problem], status: 'open', firstSeenAt: nowIso,
          };
          incident.lastSeenAt = nowIso;
          incident.evidence = { total: a.total, failures, dominantCount, accounts: a.accounts.size, days: a.days.size, successRate: activities[key].successRate, sample: a.sample, activeEndpoint: ep.active };
          if (!existing) {
            state.incidents.unshift(incident);
            this._audit(state, { type: 'activity-incident-open', channelId: a.channelId, activityId: a.activityId, category: problem });
            if (canAutoSwitch) {
              const target = ep.candidates.find((c) => c !== ep.active);
              const probe = await probeEndpoint(target);
              // The only asynchronous boundary: a new deploy or a human decision wins.
              if (initialState !== this._revision || this._readConfig().alertOnly ||
                  JSON.stringify(ep) !== JSON.stringify(endpointStateFor(this.db, a.channelId))) {
                return { ok: false, skipped: 'state-changed' };
              }
              if (probe.ok) {
                const sw = switchEndpoint(this.db, a.channelId, target, 'auto-endpoint-gone');
                incident.autoSwitchedTo = sw.to; incident.needsManual = false;
                this._audit(state, { type: 'endpoint-auto-switch', channelId: a.channelId, from: sw.from, to: sw.to });
              } else {
                incident.needsManual = true;
                incident.evidence.candidateProbeFailed = probe.reason;
              }
            }
            void this.notifier?.notify({
              event: 'protocol_watch_incident', level: incident.needsManual ? 'critical' : 'warn',
              targetId: a.channelId,
              title: `[领取/签到] ${a.channelId} ${a.activityName} 疑似${incident.label}`,
              message: `${a.channelId} ${a.activityName} 近7天 ${a.total} 次失败 ${failures} 次，主因：${incident.label}。${incident.suggestion}`,
              details: { channelId: a.channelId, activityId: a.activityId, category: problem, evidence: incident.evidence },
            }, { dedupeKey: `protocol-watch:${id}`, dedupeMs: 6 * 3600_000 });
          }
        }
        if (healthy) {
          for (const inc of state.incidents) {
            if (inc.scope === 'activity' && inc.channelId === a.channelId && inc.activityId === a.activityId && inc.status === 'open' && (!inc.needsManual || recentlyRecovered)) {
              inc.status = 'resolved'; inc.resolvedAt = nowIso;
              void this.notifier?.notify({event:'activity_recovered',level:'info',targetId:inc.id,
                title:`[${a.channelId}] ${a.activityName} 已恢复`, message:'当前活动最新记录已恢复，无待核实失败账号。'});
              this._audit(state, { type: 'activity-incident-resolved', channelId: a.channelId, activityId: a.activityId, category: inc.category, ...(recentlyRecovered ? { note: 'recent-runs-recovered' } : {}) });
            }
          }
        }
      }
      // Auto-resolve stale open activity incidents for channels whose accounts are all disabled OR have no recent failures
      for (const inc of state.incidents) {
        if (inc.scope === 'activity' && inc.status === 'open') {
          const chStat = channelAccountStats.get(String(inc.channelId || ''));
          if (chStat && chStat.total > 0 && chStat.enabled === 0) {
            inc.status = 'resolved';
            inc.resolvedAt = nowIso;
            this._audit(state, { type: 'activity-incident-resolved', channelId: inc.channelId, activityId: inc.activityId, category: inc.category, note: 'all-accounts-disabled' });
          } else {
            const actState = activities[`${inc.channelId}:${inc.activityId}`];
            const catCount = Number(actState?.categories?.[inc.category] || 0);
            const recent24hCount = Number(actState?.recent24hCategories?.[inc.category] || 0);
            const latestCats = Array.isArray(actState?.latestCategories) ? actState.latestCategories : [];
            const isTransientCat = TRANSIENT_ACT_CATS.has(inc.category);
            const transientCleared = Boolean(actState && isTransientCat && (recent24hCount === 0 || !latestCats.includes(inc.category)));
            const categorySuperseded = Boolean(actState && inc.category && actState.dominantCategory && inc.category !== actState.dominantCategory && recent24hCount === 0);
            if (activityReadOk && ((actState && (actState.failures === 0 || catCount === 0 || transientCleared || categorySuperseded)) || (!actState && actRows.length < 30000))) {
              inc.status = 'resolved';
              inc.resolvedAt = nowIso;
              this._audit(state, {
                type: 'activity-incident-resolved',
                channelId: inc.channelId,
                activityId: inc.activityId,
                category: inc.category,
                note: !actState ? 'no-enabled-failures-in-window' : actState.failures === 0 ? 'non-fatal-cleared' : transientCleared ? 'transient-cleared' : 'category-superseded',
              });
            }
          }
        }
      }
      if (this.activeChannelIds) {
        state.incidents = state.incidents.filter((inc) => !inc?.channelId || inc.channelId === '*' || this.activeChannelIds.has(inc.channelId));
        if (state.observations && typeof state.observations === 'object') {
          for (const okKey of Object.keys(state.observations)) {
            const obsCh = okKey.startsWith('act:') ? okKey.slice(4).split(':')[0] : okKey;
            if (obsCh && !this.activeChannelIds.has(obsCh)) delete state.observations[okKey];
          }
        }
      }
      if (activityReadOk) state.activities = activities;
      state.activitySummary = !activityReadOk ? {...state.activitySummary, readFailed:true} : {
        readFailed:false, pendingAccountsByActivity:Object.values(activities).reduce((n,a) => n+a.pendingAccounts,0),
        windowDays: 7, activityCount: Object.keys(activities).length,
        channelCoverage: Object.keys(ACTIVITY_ENDPOINT_CATALOG).length,
        total: actTotal, successRate: actTotal ? Math.round((actOk / actTotal) * 1000) / 1000 : null,
        openIncidents: state.incidents.filter((i) => i.status === 'open' && i.scope === 'activity').length,
      };

      const overallRate = totalReq ? totalOk / totalReq : null;
      let rollback = null;
      const latest = state.configPackage;
      const releases = state.releases || [];
      if (!releases.length && latest?.label?.startsWith('post-deploy:') && state.verification?.status !== 'rolled-back') {
        releases.push({ id: latest.id, at: latest.at, label: latest.label, change: latest.change || { key: latest.label.slice('post-deploy:'.length).split('@')[0] } });
        state.releases = releases;
      }
      for (const release of releases) {
        if (release.closedAt) continue;
        const current = release.id === latest?.id && release.at === latest.at && release.label === latest.label;
        const pkg = current ? latest : release;
        try {
          const check = verifyRelease(this.db, pkg);
          if (check) {
            let canary = release.canary || (current ? latest?.canary : null) || null;
            if (canary) check.canary = canary;
            const zeroFailures = (check.channels || []).every(c => c.after?.ok === c.after?.total);
            let canaryVerified = Boolean(canary && (canary.status === 'passed' || canary.status === 'offline_verified') && zeroFailures);
            const noEnabledAccounts = channelAccountStats.size > 0
              && check.channels.length > 0
              && check.channels.every((c) => (channelAccountStats.get(c.id)?.enabled || 0) === 0);
            // Before closing an expired no-traffic/insufficient release with an unconfirmed canary,
            // run one active read-only canary re-check so healthy channels don't deadlock on idle traffic.
            if (check.expired && (check.status === 'no-traffic' || check.status === 'insufficient') && !canaryVerified && !noEnabledAccounts && typeof this.onReverifyRelease === 'function' && zeroFailures) {
              try {
                const liveVer = getClientVersionSnapshot().clients?.[check.key]?.activeVersion;
                if (liveVer === check.version) {
                  const reCanary = await this.onReverifyRelease(check.key, check.version);
                  if (reCanary && (reCanary.status === 'passed' || reCanary.status === 'offline_verified')) {
                    canary = { status: reCanary.status, summary: reCanary.summary || '', at: reCanary.at || nowIso };
                    release.canary = canary;
                    check.canary = canary;
                    if (current && latest) latest.canary = canary;
                    canaryVerified = true;
                  }
                }
              } catch { /* keep existing status */ }
            }
            if (check.expired && (check.status === 'no-traffic' || check.status === 'insufficient' || check.status === 'unmapped')) {
              if (canaryVerified) {
                check.status = canary.status === 'passed' ? 'canary-verified' : 'offline-verified';
              } else if (check.status === 'no-traffic' && noEnabledAccounts) {
                check.status = 'no-enabled-accounts';
              }
            }
            release.result = check;
            if (check.expired) { release.closedAt = nowIso; delete release.restorePoint; }
            if (current || (state.verification?.packageId === check.packageId && state.verification?.at === check.at)) state.verification = check;
            const previous = state.previousConfigPackage;
            let restored = false;
            if (check.status === 'regression' && !check.expired && !cfg.alertOnly && cfg.autoRollback) {
              if (release.restorePoint) {
                const result = this.rollbackRelease(state, release, 'channel-regression');
                if (result.rolledBack) { rollback = result; restored = true; }
                else check.reason = result.reason;
              } else if ((!Object.hasOwn(release, 'restorePoint') || !this.getOverridesSnapshot) && current && previous?.label === `pre-deploy:${check.key}` && previous.id !== pkg.id &&
                         !(state.rollbackCooldownUntil > Date.now())) {
                // Legacy packages have only a global snapshot: require full equality.
                const live = getClientVersionSnapshot().clients;
                if (Object.entries(pkg.versions).every(([k, v]) => live[k]?.activeVersion === v) &&
                    (!pkg.overrides || hashOf(this.getOverridesSnapshot?.()) === hashOf(pkg.overrides))) {
                  rollback = this.rollbackConfigPackage(state, 'channel-regression');
                  restored = true;
                } else check.reason = 'configuration-changed';
              }
              if (restored) {
                this.onAutoRollback?.({ key: check.key, from: pkg.change?.from || previous?.versions?.[check.key] || '',
                  to: check.version, reason: 'channel-regression',
                  overrideSummary: pkg.change ? {
                    userAgent: pkg.change.userAgentChanged ? 'changed' : '',
                    headerKeys: pkg.change.headerKeys || [],
                    removeHeaders: pkg.change.removeHeaders || [],
                    runtimeKeys: pkg.change.runtimeKeys || [],
                    pathRewritesCount: pkg.change.pathRewritesCount || 0,
                    queryParamKeys: pkg.change.queryParamKeys || [],
                    bodyDefaultKeys: pkg.change.bodyDefaultKeys || [],
                  } : null });
              }
            }
            const okStatuses = new Set(['healthy', 'canary-verified', 'offline-verified', 'no-enabled-accounts']);
            if (['regression', 'degraded'].includes(check.status) || (check.expired && !okStatuses.has(check.status))) {
              const id = `release:${pkg.id}:${pkg.at}`;
              if (!state.incidents.some(i => i.id === id)) {
                const label = restored ? '已回滚，需复核' : '升级未通过验收';
                state.incidents.unshift({ id, scope: 'release', channelId: check.key, category: 'release',
                  needsManual: true, status: 'open', label, firstSeenAt: nowIso, lastSeenAt: nowIso,
                  suggestion: '核对正式请求样本和官方接口契约，未验证前不要继续自动升级。',
                  evidence: { key: check.key, to: check.version, status: check.status } });
                this._audit(state, { type: 'release-review', id, status: check.status });
                void this.notifier?.notify({ event: 'protocol_watch_incident', level: 'warn', targetId: id,
                  title: `[${check.key}] ${label}`, message: `v${check.version}: ${check.status}` });
              }
            }
          }
        } catch (err) {
          release.result = { key: pkg.change?.key, status: 'verification-error', at: nowIso };
          if (current) state.verification = release.result;
          this._audit(state, { type: 'verification-error', message: redact(err.message) });
          const id = `verification:${pkg.id}:${pkg.at}`;
          if (!state.incidents.some(i => i.id === id)) {
            const key = pkg.change?.key || 'unknown';
            state.incidents.unshift({ id, scope: 'release', channelId: key, category: 'release', label: '升级验收或回滚失败',
              firstSeenAt: nowIso, lastSeenAt: nowIso, status: 'open', needsManual: true,
              evidence: { key, to: pkg.change?.to, status: 'verification-error' }, suggestion: '请核对持久化配置与当前运行版本。' });
            void this.notifier?.notify({ event: 'protocol_watch_incident', level: 'critical', targetId: id,
              title: `[${key}] 升级验收异常`, message: '配置验收或回滚未完成，请人工核对。' });
          }
        }
      }

      // Re-verify existing stale open `no-traffic` release incidents: close cleanly when either
      // (a) all mapped channels currently have 0 enabled accounts (zero live exposure), or
      // (b) live active canary passes now (never touches regression/degraded reviews).
      const snapClients = getClientVersionSnapshot().clients || {};
      for (const inc of state.incidents) {
        if (inc.scope !== 'release' || inc.status !== 'open' || inc.evidence?.status !== 'no-traffic' || !inc.evidence?.key || !inc.evidence?.to) continue;
        const catalogEntry = BUILTIN_CLIENT_CATALOG.find((c) => c.key === inc.evidence.key);
        const mappedIds = (catalogEntry?.channelIds || [catalogEntry?.channelId]).filter((id) => id && id !== '*');
        const zeroEnabledAccounts = channelAccountStats.size > 0
          && mappedIds.length > 0
          && mappedIds.every((cid) => (channelAccountStats.get(cid)?.enabled || 0) === 0);
        if (zeroEnabledAccounts) {
          inc.status = 'resolved';
          inc.resolvedAt = nowIso;
          inc.evidence.canary = { status: 'no-enabled-accounts', summary: '映射渠道当前无启用账号，无线上暴露风险，已自动解除锁定', at: nowIso };
          this._audit(state, { type: 'release-no-enabled-accounts', id: inc.id, key: inc.evidence.key, to: inc.evidence.to });
          continue;
        }
        if (typeof this.onReverifyRelease !== 'function') continue;
        if (snapClients[inc.evidence.key]?.activeVersion !== inc.evidence.to) continue;
        try {
          const re = await this.onReverifyRelease(inc.evidence.key, inc.evidence.to);
          if (re?.status === 'passed' || (re?.status === 'offline_verified' && re?.noEnabledAccounts === true)) {
            inc.status = 'resolved';
            inc.resolvedAt = nowIso;
            inc.evidence.canary = { status: re.noEnabledAccounts ? 'no-enabled-accounts' : re.status, summary: re.summary || '', at: re.at || nowIso };
            this._audit(state, { type: re.noEnabledAccounts ? 'release-no-enabled-accounts' : 'release-canary-reverified', id: inc.id, key: inc.evidence.key, to: inc.evidence.to });
          }
        } catch { /* keep open */ }
      }

      state.channels = channels;
      state.lastCheckAt = nowIso;
      state.summary = {
        trigger: opts.trigger || 'manual', windowHours: cfg.windowHours,
        channelCount: Object.keys(channels).length, totalRequests: totalReq,
        successRate: overallRate == null ? null : Math.round(overallRate * 1000) / 1000,
        openIncidents: state.incidents.filter((i) => i.status === 'open').length,
        manualIncidents: state.incidents.filter((i) => i.status === 'open' && i.needsManual).length,
        rollback,
      };
      state.history.unshift({ at: nowIso, type: 'protocol-check', ...state.summary });
      this._save(state);
      return { ok: true, summary: state.summary, channels, incidents: state.incidents.filter((i) => i.status === 'open') };
    } finally { this._running = false; }
  }

  async switchVerified(channelId, target) {
    const ep = endpointStateFor(this.db, channelId);
    const candidate = target || ep.candidates.find(c => c !== ep.active);
    if (!candidate || !ep.candidates.includes(candidate) || candidate === ep.active) throw new Error('请先配置有效备用地址');
    const probe = await probeEndpoint(candidate);
    if (!probe.ok) throw new Error(`备用服务未通过就绪检查：${probe.reason}`);
    if (JSON.stringify(ep) !== JSON.stringify(endpointStateFor(this.db, channelId))) throw new Error('配置已改变，请重新检查');
    const state = this._readState();
    const sw = switchEndpoint(this.db, channelId, candidate, 'manual');
    this._audit(state, { type: 'endpoint-switch', channelId, from: sw.from, to: sw.to });
    this._save(state);
    return { ok: true, action: 'endpoint-switch', status: this.getStatus() };
  }

  performAction({ action, id, channelId, target } = {}) {
    const state = this._readState();
    const act = String(action || '').trim().toLowerCase();
    if (act === 'dismiss' || act === 'resolve') {
      const inc = state.incidents.find((i) => i.id === id && i.status === 'open');
      if (!inc) { const e = new Error('未找到待处理项'); e.statusCode = 404; throw e; }
      if (act === 'dismiss' && ['disguise', 'release'].includes(inc.scope)) throw new Error('兼容性审核必须明确确认，不能忽略');
      inc.status = act === 'dismiss' ? 'dismissed' : 'resolved';
      inc.resolvedAt = new Date().toISOString();
      this._audit(state, { type: `incident-${inc.status}`, channelId: inc.channelId, category: inc.category });
    } else if (act === 'rollback') {
      this.rollbackConfigPackage(state, 'manual');
    } else if (act === 'snapshot') {
      this.snapshotConfigPackage(state, 'manual-snapshot');
    } else if (act === 'endpoint-switch') {
      return this.switchVerified(String(channelId || ''), target);
    } else if (act === 'endpoint-rollback') {
      const sw = rollbackEndpoint(this.db, String(channelId || ''));
      this._audit(state, { type: 'endpoint-rollback', channelId, from: sw.from, to: sw.to });
    } else {
      throw new Error('仅支持 dismiss / resolve / rollback / snapshot / endpoint-switch / endpoint-rollback');
    }
    this._save(state);
    return { ok: true, action: act, status: this.getStatus() };
  }
}
