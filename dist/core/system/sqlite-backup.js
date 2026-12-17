// Shared async online SQLite backup helpers for channel-proxy-hub.
// Used by the hot-update manager, OSS cloud backup and the admin snapshot endpoint.
//
// Why: a synchronous `VACUUM INTO` on a multi-hundred-MB database blocks the Node event loop for the
// whole copy (all proxied requests stall). better-sqlite3 `db.backup()` and node:sqlite `backup()` copy
// pages incrementally across ticks, so the gateway keeps serving while the snapshot is taken.
// `VACUUM INTO` remains the fallback only when neither API is available.

import fs from 'node:fs';

/** Refuse a hot backup that would leave the volume nearly full (half-written backups + WAL growth). */
export function assertBackupHeadroom(dbPath, backupDir) {
    if (!dbPath || dbPath === ':memory:') return;
    if (typeof fs.statfsSync !== 'function') return;
    let dbBytes = 0;
    for (const f of [dbPath, `${dbPath}-wal`]) {
        try {
            dbBytes += fs.statSync(f).size;
        }
        catch {
            // missing wal is fine
        }
    }
    let st;
    try {
        st = fs.statfsSync(backupDir);
    }
    catch {
        return;
    }
    const free = Number(st.bavail) * Number(st.bsize);
    const need = Math.ceil(dbBytes * 1.2) + 64 * 1024 * 1024;
    if (Number.isFinite(free) && free < need) {
        throw new Error(`磁盘剩余空间不足：可用 ${(free / 1048576).toFixed(0)} MiB，热备至少需要 ${(need / 1048576).toFixed(0)} MiB`);
    }
}

/**
 * Consistent online backup without blocking the event loop for the whole copy:
 * better-sqlite3 `db.backup()` / node:sqlite `backup()` copy pages incrementally across ticks.
 * Falls back to the synchronous `VACUUM INTO` only when neither API exists.
 */
export async function runOnlineSqliteBackup(adapter, target) {
    const raw = adapter?.db;
    if (raw && typeof raw.backup === 'function') {
        await raw.backup(target);
        return 'better-sqlite3-backup';
    }
    if (raw) {
        try {
            const sqlite = await import('node:sqlite');
            if (typeof sqlite.backup === 'function') {
                await sqlite.backup(raw, target);
                return 'node-sqlite-backup';
            }
        }
        catch {
            // fall through to VACUUM INTO
        }
    }
    const escaped = target.replace(/'/g, "''");
    adapter.exec(`VACUUM INTO '${escaped}'`);
    return 'vacuum-into';
}
