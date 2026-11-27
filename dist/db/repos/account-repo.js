import crypto from 'node:crypto';
import { randomDesktopDeviceName, randomDesktopModel, randomDigits, randomScreenResolution, } from '../../core/disguise/fingerprint-store.js';
import { getEffectiveNearestExpiryAt } from '../../core/router/account-selector.js';
function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim())
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
function mapRow(row) {
    const quotaDetail = row.quota_detail_json
        ? safeJsonParse(row.quota_detail_json, null)
        : null;
    const rawNearestExpiry = row.nearest_expiry_at != null ? Number(row.nearest_expiry_at) : null;
    const effectiveNearestExpiry = getEffectiveNearestExpiryAt({
        nearestExpiryAt: Number.isFinite(rawNearestExpiry) ? rawNearestExpiry : null,
        quotaDetail,
    }, Date.now());
    const maxConc = Number(row.max_concurrency ?? 2);
    const prio = Number(row.priority ?? 100);
    return {
        id: String(row.id),
        channelId: row.channel_id,
        name: String(row.name),
        enabled: Number(row.enabled) === 1,
        proxyMode: (row.proxy_mode === 'bound' ? 'bound' : 'direct'),
        proxyId: row.proxy_id != null ? String(row.proxy_id) : null,
        maxConcurrency: Number.isFinite(maxConc) ? Math.max(1, Math.round(maxConc)) : 2,
        priority: Number.isFinite(prio) ? prio : 100,
        remainCredits: row.remain_credits != null && Number.isFinite(Number(row.remain_credits)) ? Number(row.remain_credits) : null,
        nearestExpiryAt: effectiveNearestExpiry,
        credentials: safeJsonParse(row.credentials_json, {}),
        fingerprint: safeJsonParse(row.fingerprint_json, {}),
        quotaDetail,
        checkinState: safeJsonParse(row.checkin_state_json, {}),
        cooldownUntil: row.cooldown_until != null ? Number(row.cooldown_until) : null,
        lastError: row.last_error != null ? String(row.last_error) : null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}
export class AccountRepo {
    db;
    constructor(db) {
        this.db = db;
    }
    listByChannel(channelId) {
        const rows = this.db
            .prepare('SELECT * FROM channel_accounts WHERE channel_id = ? ORDER BY priority ASC, created_at ASC')
            .all(channelId);
        return rows.map(mapRow);
    }
    getById(channelId, accountId) {
        const row = this.db
            .prepare('SELECT * FROM channel_accounts WHERE channel_id = ? AND id = ?')
            .get(channelId, accountId);
        return row ? mapRow(row) : null;
    }
    create(channelId, input) {
        const prefix = `${channelId}-`;
        const rawId = (input.id || '').trim();
        const id = rawId
            ? rawId.startsWith(prefix)
                ? rawId
                : `${prefix}${rawId}`
            : `${prefix}${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const proxyMode = input.proxyMode ?? (input.proxyId ? 'bound' : 'direct');
        const proxyId = proxyMode === 'bound' ? input.proxyId ?? null : null;
        const creds = input.credentials ?? {};
        const fp = {
            ...(input.fingerprint ?? {}),
            deviceId: (typeof input.fingerprint?.deviceId === 'string' && input.fingerprint.deviceId.trim()) ||
                (typeof creds.deviceId === 'string' && creds.deviceId.trim()) ||
                (typeof creds.device_id === 'string' && creds.device_id.trim()) ||
                (channelId === 'trae' ? randomDigits(16) : crypto.randomUUID()),
            machineId: (typeof input.fingerprint?.machineId === 'string' && input.fingerprint.machineId.trim()) ||
                (typeof creds.machineId === 'string' && creds.machineId.trim()) ||
                crypto.randomUUID(),
            deviceMid: (typeof input.fingerprint?.deviceMid === 'string' && input.fingerprint.deviceMid.trim()) ||
                (typeof creds.device_mid === 'string' && creds.device_mid.trim()) ||
                (typeof creds.deviceMid === 'string' && creds.deviceMid.trim()) ||
                crypto.randomUUID(),
            installationId: (typeof input.fingerprint?.installationId === 'string' && input.fingerprint.installationId.trim()) ||
                crypto.randomUUID(),
            deviceName: (typeof input.fingerprint?.deviceName === 'string' && input.fingerprint.deviceName.trim()) ||
                randomDesktopDeviceName(),
            deviceModel: (typeof input.fingerprint?.deviceModel === 'string' && input.fingerprint.deviceModel.trim()) ||
                randomDesktopModel(),
            screenResolution: (typeof input.fingerprint?.screenResolution === 'string' && input.fingerprint.screenResolution.trim()) ||
                randomScreenResolution(),
        };
        const safeMaxConc = Number.isFinite(Number(input.maxConcurrency)) ? Math.max(1, Math.round(Number(input.maxConcurrency))) : 2;
        const safePrio = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 100;
        this.db
            .prepare(`INSERT INTO channel_accounts
         (id, channel_id, name, enabled, proxy_mode, proxy_id, max_concurrency, priority,
          remain_credits, nearest_expiry_at, credentials_json, fingerprint_json, quota_detail_json,
          checkin_state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, channelId, input.name.trim() || id, input.enabled === false ? 0 : 1, proxyMode, proxyId, safeMaxConc, safePrio, input.remainCredits ?? null, input.nearestExpiryAt ?? null, JSON.stringify(creds), JSON.stringify(fp), input.quotaDetail ? JSON.stringify(input.quotaDetail) : null, '{}', now, now);
        return this.getById(channelId, id);
    }
    updateProxyBinding(channelId, accountId, proxyMode, proxyId) {
        this.db
            .prepare(`UPDATE channel_accounts
         SET proxy_mode = ?, proxy_id = ?, updated_at = ?
         WHERE channel_id = ? AND id = ?`)
            .run(proxyMode, proxyMode === 'bound' ? proxyId : null, Date.now(), channelId, accountId);
        return this.getById(channelId, accountId);
    }
    update(channelId, accountId, patch) {
        const existing = this.getById(channelId, accountId);
        if (!existing)
            return null;
        const nextProxyMode = patch.proxyMode ?? existing.proxyMode;
        const nextProxyId = patch.proxyId !== undefined
            ? patch.proxyId
            : nextProxyMode === 'direct'
                ? null
                : existing.proxyId;
        const safeMaxConc = patch.maxConcurrency != null && Number.isFinite(Number(patch.maxConcurrency))
            ? Math.max(1, Math.round(Number(patch.maxConcurrency)))
            : existing.maxConcurrency;
        const safePrio = patch.priority != null && Number.isFinite(Number(patch.priority))
            ? Number(patch.priority)
            : existing.priority;
        this.db
            .prepare(`UPDATE channel_accounts SET
          name = ?, enabled = ?, proxy_mode = ?, proxy_id = ?,
          max_concurrency = ?, priority = ?, remain_credits = ?, nearest_expiry_at = ?,
          credentials_json = ?, fingerprint_json = ?, quota_detail_json = ?,
          checkin_state_json = ?, cooldown_until = ?, last_error = ?, updated_at = ?
         WHERE channel_id = ? AND id = ?`)
            .run(patch.name ?? existing.name, (patch.enabled ?? existing.enabled) ? 1 : 0, nextProxyMode, nextProxyMode === 'bound' ? nextProxyId : null, safeMaxConc, safePrio, patch.remainCredits !== undefined ? patch.remainCredits : existing.remainCredits, patch.nearestExpiryAt !== undefined ? patch.nearestExpiryAt : existing.nearestExpiryAt, JSON.stringify(patch.credentials ?? existing.credentials), JSON.stringify(patch.fingerprint ?? existing.fingerprint), patch.quotaDetail !== undefined
            ? patch.quotaDetail
                ? JSON.stringify(patch.quotaDetail)
                : null
            : existing.quotaDetail
                ? JSON.stringify(existing.quotaDetail)
                : null, JSON.stringify(patch.checkinState ?? existing.checkinState), patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil, patch.lastError !== undefined ? patch.lastError : existing.lastError, Date.now(), channelId, accountId);
        return this.getById(channelId, accountId);
    }
    delete(channelId, accountId) {
        const res = this.db
            .prepare('DELETE FROM channel_accounts WHERE channel_id = ? AND id = ?')
            .run(channelId, accountId);
        return Number(res.changes) > 0;
    }
    /** Startup one-time backfill so existing accounts never rotate random device IDs per request */
    backfillMissingFingerprints() {
        const rows = this.db.prepare('SELECT * FROM channel_accounts').all();
        let updated = 0;
        for (const row of rows) {
            const acc = mapRow(row);
            const fp = { ...(acc.fingerprint ?? {}) };
            let changed = false;
            if (!fp.deviceId) {
                fp.deviceId =
                    (typeof acc.credentials?.deviceId === 'string' && acc.credentials.deviceId.trim()) ||
                        (typeof acc.credentials?.device_id === 'string' && acc.credentials.device_id.trim()) ||
                        (acc.channelId === 'trae' ? randomDigits(16) : crypto.randomUUID());
                changed = true;
            }
            if (!fp.machineId) {
                fp.machineId =
                    (typeof acc.credentials?.machineId === 'string' && acc.credentials.machineId.trim()) ||
                        (typeof acc.credentials?.machine_id === 'string' && acc.credentials.machine_id.trim()) ||
                        crypto.randomUUID();
                changed = true;
            }
            if (!fp.deviceMid) {
                fp.deviceMid =
                    (typeof acc.credentials?.deviceMid === 'string' && acc.credentials.deviceMid.trim()) ||
                        (typeof acc.credentials?.device_mid === 'string' && acc.credentials.device_mid.trim()) ||
                        crypto.randomUUID();
                changed = true;
            }
            if (!fp.installationId) {
                fp.installationId = crypto.randomUUID();
                changed = true;
            }
            if (!fp.deviceName) {
                fp.deviceName = randomDesktopDeviceName();
                changed = true;
            }
            if (!fp.deviceModel) {
                fp.deviceModel = randomDesktopModel();
                changed = true;
            }
            if (!fp.screenResolution) {
                fp.screenResolution = randomScreenResolution();
                changed = true;
            }
            if (changed) {
                this.db
                    .prepare('UPDATE channel_accounts SET fingerprint_json = ? WHERE channel_id = ? AND id = ?')
                    .run(JSON.stringify(fp), acc.channelId, acc.id);
                updated++;
            }
        }
        return updated;
    }
    toPublicAccount(acc) {
        const summary = {};
        const redactStr = (s) => (s.length <= 8 ? '****' : `${s.slice(0, 4)}****${s.slice(-4)}`);
        const redactUrlSecrets = (raw) => {
            const s = String(raw || '').trim();
            if (!s)
                return s;
            try {
                const u = new URL(s);
                if (u.username || u.password) {
                    u.username = '***';
                    u.password = '';
                }
                for (const [qk, qv] of Array.from(u.searchParams.entries())) {
                    if (/(key|token|secret|auth|pass|sig|credential)/i.test(qk) && qv) {
                        u.searchParams.set(qk, redactStr(qv));
                    }
                }
                return u.toString();
            }
            catch {
                return s
                    .replace(/\/\/[^/@\s]+@/g, '//***@')
                    .replace(/([?&](?:api_?key|key|token|access_token|secret|auth|password|sig|signature)=)[^&\s]+/gi, '$1***');
            }
        };
        for (const [k, v] of Object.entries(acc.credentials)) {
            if (v == null || v === '')
                continue;
            if (k === '_discoveredModels' && Array.isArray(v)) {
                summary._discoveredModels = v.map(String).filter(Boolean).slice(0, 500);
                continue;
            }
            const lower = k.toLowerCase();
            const str = String(v);
            if (k === 'customHeaders' || k === 'extraBodyJson') {
                try {
                    const obj = JSON.parse(str);
                    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                        const cleanObj = {};
                        for (const [hk, hv] of Object.entries(obj)) {
                            const hl = String(hk).toLowerCase();
                            const hsv = hv == null ? '' : typeof hv === 'string' ? hv : JSON.stringify(hv);
                            cleanObj[hk] = /(auth|key|token|secret|pass|cookie|bearer|signature)/i.test(hl) ? redactStr(hsv) : hv;
                        }
                        summary[k] = JSON.stringify(cleanObj);
                        continue;
                    }
                }
                catch {
                    // fall through to generic redaction
                }
            }
            if (lower === 'baseurl' || lower === 'endpoint' || lower === 'balanceendpoint' || lower.endsWith('url')) {
                summary[k] = redactUrlSecrets(str);
            }
            else if (lower.includes('token') ||
                lower.includes('key') ||
                lower.includes('jwt') ||
                lower.includes('secret') ||
                lower.includes('password') ||
                lower.includes('cookie') ||
                lower.includes('session') ||
                lower.includes('header') ||
                lower.includes('auth') ||
                lower.includes('jwk') ||
                lower.includes('private') ||
                lower.includes('verifier') ||
                lower === 'ak' ||
                lower === 'sk') {
                summary[k] = redactStr(str);
            }
            else if (lower.includes('phone') && str.length >= 7) {
                summary[k] = `${str.slice(0, 3)}****${str.slice(-4)}`;
            }
            else {
                summary[k] = str;
            }
        }
        const { credentials: _ignored, fingerprint, ...rest } = acc;
        const { devicePrivateKey: _privKey, ...safeFingerprint } = fingerprint || {};
        const nearestExpiryAt = getEffectiveNearestExpiryAt(rest, Date.now());
        if (acc.channelId === 'custom-api') {
            const rawK = String(acc.credentials?.apiKey || acc.credentials?.accessToken || '').trim();
            const uniqKeys = rawK ? Array.from(new Set(rawK.split(/[\r\n,;]+/).map((x) => x.trim()).filter(Boolean))) : [];
            summary._keyCount = String(uniqKeys.length);
            summary._maskedKeys = uniqKeys.slice(0, 10).map((kk) => redactStr(kk));
        }
        return { ...rest, nearestExpiryAt, fingerprint: safeFingerprint, credentialsSummary: summary };
    }
}
//# sourceMappingURL=account-repo.js.map