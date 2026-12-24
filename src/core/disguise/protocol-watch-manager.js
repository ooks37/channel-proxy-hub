// Protocol watch: passive-traffic fingerprinting + classified incidents + config-package rollback.
// Safety boundary: only known, config-layer, reversible changes may auto-apply (handled by
// DisguiseWatchManager autoDeploy for client versions / UA / header overrides). Auth flow,
// signature algorithm/field-set, encryption and breaking parse changes NEVER auto-apply here;
// they become pending-repair incidents for a human. Baselines store structure only, no secrets.
import crypto from 'node:crypto';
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
  if (s === 404 || s === 410 || /not found|enotfound|getaddrinfo|dns|no such host|路径不存在|地址失效/.test(m)) return 'endpoint_gone';
  return 'unknown';
}

// Activity (claim/checkin/quota) failures: message-only classification.
// "未开窗/已领取/无可领/需网页排队/防封止损" is a normal outcome, never an incident.
export function classifyActivityFailure(message) {
  const m = String(message || '').toLowerCase();
  if (/已领取|已签到|already|未开窗|未开放|没有可领|无可领|未检测到可领取|not deployed|notdeployed|活动未开始|已结束|no plan|暂无|link the web queue record|free ?套餐|无需签到|按防封策略|\b9074\b|free_reward_rejected|ineligible/.test(m)) return null;
  if (/404|410|not found|enotfound|getaddrinfo|dns|no such host|路径不存在|地址失效|endpoint.*gone/.test(m)) return 'endpoint_gone';
  if (/401|403|unauthor|unauthenticated|登录态已失效|请先登录|iam authentication/.test(m)) return 'auth_expired';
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
    try {
      const row = this.db?.prepare?.('SELECT value FROM app_meta WHERE key = ?')?.get(CONFIG_KEY);
      const p = parse(row?.value, null);
      if (!p || typeof p !== 'object') return defaults;
      return {
        enabled: p.enabled !== false,
        intervalMin: VALID_INTERVALS.has(Number(p.intervalMin)) ? Number(p.intervalMin) : 60,
        alertOnly: Boolean(p.alertOnly),
        autoRollback: p.autoRollback !== false,
        windowHours: [6, 12, 24, 72].includes(Number(p.windowHours)) ? Number(p.windowHours) : 24,
      };
    } catch { return defaults; }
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
      if (!p || typeof p !== 'object') return fb;
      return { ...fb, ...p,
        channels: p.channels || {}, baselines: p.baselines || {}, candidates: p.candidates || {},
        observations: p.observations || {}, incidents: Array.isArray(p.incidents) ? p.incidents : [],
        audit: Array.isArray(p.audit) ? p.audit.slice(0, AUDIT_LIMIT) : [],
        history: Array.isArray(p.history) ? p.history.slice(0, HISTORY_LIMIT) : [] };
    } catch { return fb; }
  }

  _save(state) {
    state.audit = (state.audit || []).slice(0, AUDIT_LIMIT);
    state.history = (state.history || []).slice(0, HISTORY_LIMIT);
    try {
      this.db?.prepare?.('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')?.run(STATE_KEY, JSON.stringify(state));
    } catch (err) { console.error('[protocol-watch] persist failed:', err?.message || err); }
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

  getStatus() {
    const config = this._readConfig();
    const state = this._readState();
    const open = state.incidents.filter((i) => i.status === 'open');
    const manual = open.filter((i) => i.needsManual);
    const health = manual.length ? 'red' : open.length ? 'yellow' : 'green';
    return {
      ok: true, config, running: this._running, nextRunAt: this._nextRunAt,
      webhookConfigured: this.webhookConfigured(),
      webhookWarning: this.webhookConfigured() ? null : '通知 Webhook 未配置，告警发不出去，只能在设置页看待处理项。',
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
      const pkg = this.snapshotConfigPackage(st, label);
      this._save(st);
      return pkg;
    } catch {
      return null;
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

  rollbackConfigPackage(state, reason = 'manual') {
    const prev = state.previousConfigPackage;
    if (!prev?.versions) throw new Error('没有可回滚的上一版配置包');
    let overridesRestored = null;
    if (prev.overrides && this.onRollbackOverrides) {
      try {
        overridesRestored = this.onRollbackOverrides(prev.overrides);
      } catch {
        // best-effort override rollback
      }
    }
    const applied = [];
    for (const [key, version] of Object.entries(prev.versions)) {
      const res = setDynamicClientVersion(key, version, { allowDowngrade: true });
      if (res?.accepted) {
        applied.push(key);
        // Only persist via onRollbackVersion when legacy snapshots lack an overrides map
        if (!prev.overrides) {
          try { this.onRollbackVersion?.(key, version); } catch { /* best-effort persist */ }
        }
      }
    }
    const cur = state.configPackage;
    state.configPackage = prev;
    state.previousConfigPackage = cur;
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
            if (inc.channelId === ch && inc.status === 'open' && !inc.needsManual) {
              inc.status = 'resolved'; inc.resolvedAt = nowIso;
              this._audit(state, { type: 'incident-resolved', channelId: ch, category: inc.category });
            }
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
           FROM channel_activity_logs WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT 30000`,
        )?.all(actSince) || [];
      } catch { activityReadOk = false; }
      const byAct = {};
      for (const r of actRows) {
        const accIdStr = String(r.account_id || '');
        const chStat = channelAccountStats.get(String(r.channel_id || ''));
        // Ignore stale failure logs from accounts that have already been disabled (prevents ghost incidents)
        if (accIdStr && (disabledAccountIds.has(accIdStr) || (chStat && !knownAccounts.has(`${r.channel_id}:${accIdStr}`)))) continue;
        if (chStat && chStat.total > 0 && chStat.enabled === 0) continue;
        const key = `${r.channel_id}:${r.activity_id}`;
        const a = byAct[key] || (byAct[key] = {
          channelId: String(r.channel_id), activityId: String(r.activity_id),
          activityName: r.activity_name || r.activity_id, total: 0, ok: 0,
          recentOkStreak: 0, streakBroken: false, latestByAccount: new Map(), failedAccounts: new Set(), failedDays: new Set(),
          categories: {}, accounts: new Set(), days: new Set(), sample: null,
        });
        a.total++;
        a.accounts.add(String(r.account_id || ''));
        a.days.add(new Date(Number(r.created_at) + 8 * 3600_000).toISOString().slice(0, 10));
        if (!a.latestByAccount.has(accIdStr)) a.latestByAccount.set(accIdStr, Boolean(r.success || r.already_completed || !classifyActivityFailure(r.message)));
        if (r.success || r.already_completed) {
          a.ok++;
          if (!a.streakBroken) a.recentOkStreak++;
        }
        else {
          const cat = classifyActivityFailure(r.message);
          if (cat) {
            a.streakBroken = true;
            a.failedAccounts.add(accIdStr);
            a.failedDays.add(new Date(Number(r.created_at) + 8 * 3600000).toISOString().slice(0,10));
            a.categories[cat] = (a.categories[cat] || 0) + 1;
            if (!a.sample && r.message) a.sample = redact(r.message);
          } else {
            a.ok++; // normal no-claim outcome
            if (!a.streakBroken) a.recentOkStreak++;
          }
        }
      }
      const activities = {};
      let actTotal = 0, actOk = 0;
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
        let problem = !recentlyRecovered && failures >= 3 && dominant && dominantCount >= Math.max(3, failures * 0.5) && rate < 0.8 ? dominant : null;
        if (problem === 'endpoint_gone' && a.failedAccounts.size < 2 && a.failedDays.size < 2) problem = null;
        const obsKey = `act:${key}`;
        const obs = (state.observations[obsKey] || []).slice(-2);
        obs.push(problem); state.observations[obsKey] = obs;
        const hits = problem ? obs.filter((x) => x === problem).length : 0;
        const healthy = recentlyRecovered || (a.total >= 3 && rate >= 0.8 && !pendingAccounts);
        activities[key] = {
          channelId: a.channelId, activityId: a.activityId, activityName: a.activityName,
          total: a.total, ok: a.ok, failures, pendingAccounts, accounts: a.accounts.size, days: a.days.size,
          successRate: rate == null ? null : Math.round(rate * 1000) / 1000,
          categories: a.categories, dominantCategory: problem,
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
            if (activityReadOk && ((actState && actState.failures === 0) || (!actState && actRows.length < 30000))) {
              inc.status = 'resolved';
              inc.resolvedAt = nowIso;
              this._audit(state, { type: 'activity-incident-resolved', channelId: inc.channelId, activityId: inc.activityId, category: inc.category, note: !actState ? 'no-enabled-failures-in-window' : 'non-fatal-cleared' });
            }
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

      // Auto-rollback guard: recent config package + broad success collapse.
      let rollback = null;
      const pkgAt = state.configPackage?.at ? Date.parse(state.configPackage.at) : 0;
      const overallRate = totalReq ? totalOk / totalReq : null;
      if (!cfg.alertOnly && cfg.autoRollback && state.previousConfigPackage
        && pkgAt && Date.now() - pkgAt < 6 * 3600_000
        && totalReq >= 10 && overallRate !== null && overallRate < 0.5
        && !(state.rollbackCooldownUntil && Date.now() < state.rollbackCooldownUntil)) {
        try { rollback = this.rollbackConfigPackage(state, 'auto-success-collapse'); } catch { rollback = null; }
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

  performAction({ action, id, channelId, target } = {}) {
    const state = this._readState();
    const act = String(action || '').trim().toLowerCase();
    if (act === 'dismiss' || act === 'resolve') {
      const inc = state.incidents.find((i) => i.id === id && i.status === 'open');
      if (!inc) { const e = new Error('未找到待处理项'); e.statusCode = 404; throw e; }
      inc.status = act === 'dismiss' ? 'dismissed' : 'resolved';
      inc.resolvedAt = new Date().toISOString();
      this._audit(state, { type: `incident-${inc.status}`, channelId: inc.channelId, category: inc.category });
    } else if (act === 'rollback') {
      this.rollbackConfigPackage(state, 'manual');
    } else if (act === 'snapshot') {
      this.snapshotConfigPackage(state, 'manual-snapshot');
    } else if (act === 'endpoint-switch') {
      const sw = switchEndpoint(this.db, String(channelId || ''), target, 'manual');
      this._audit(state, { type: 'endpoint-switch', channelId, from: sw.from, to: sw.to });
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
