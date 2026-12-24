// Single-worker journal. Store identifiers and timing only, never parameters or upstream responses.
const PREFIX = 'activity_recovery_v1:';
const DAY = 86400000;
export const beijingDayStart = now => Math.floor((now + 8 * 3600000) / DAY) * DAY - 8 * 3600000;

export class ActivityJournal {
    constructor(db) {
        this.db = db;
        this.channels = new Map();
    }
    entries(cid, now = Date.now()) {
        if (!this.channels.has(cid)) {
            const row = this.db?.prepare('SELECT value FROM app_meta WHERE key=?').get(PREFIX + cid);
            const entries = row ? JSON.parse(row.value) : [];
            if (!Array.isArray(entries)) throw new Error('任务恢复记录格式错误');
            this.channels.set(cid, entries);
        }
        const entries = this.channels.get(cid);
        const current = entries.filter(e => e.at >= beijingDayStart(now));
        if (current.length !== entries.length) this.save(cid, current);
        return current;
    }
    save(cid, entries) {
        this.db?.prepare('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)').run(PREFIX + cid, JSON.stringify(entries));
        this.channels.set(cid, entries);
    }
    set(cid, activityId, ids, state) {
        const targets = new Set(ids);
        const next = this.entries(cid).filter(e => e.activityId !== activityId || !targets.has(e.accountId));
        if (state) for (const accountId of targets) next.push({activityId, accountId, at: Date.now(), ...state});
        this.save(cid, next);
    }
    // Only compensate for a known interruption, not the first installation or arbitrary historic dates.
    heartbeat(now = Date.now()) {
        const key = PREFIX + 'heartbeat';
        const before = Number(this.db?.prepare('SELECT value FROM app_meta WHERE key=?').get(key)?.value);
        this.db?.prepare('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)').run(key, String(now));
        return before > 0 && before <= now ? Math.max(before - 90000, beijingDayStart(now), now - 6 * 3600000) : null;
    }
}
