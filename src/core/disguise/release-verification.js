import { BUILTIN_CLIENT_CATALOG } from './protocol-sync-manager.js';

const WINDOW = 6 * 3600_000;

// Compare equal windows around the deployment. Never count diagnostics or
// requests unrelated to the affected client. HTTP success is not schema proof.
export function verifyRelease(db, pkg, now = Date.now()) {
  const match = /^post-deploy:([^@]+)@(.+)$/.exec(pkg?.label || '');
  const at = Date.parse(pkg?.at);
  if (!match || !Number.isFinite(at) || at > now) return null;
  const [, key, version] = match;
  const client = BUILTIN_CLIENT_CATALOG.find(c => c.key === key);
  const ids = (client?.channelIds || [client?.channelId]).filter(id => id && id !== '*');
  const span = Math.min(now - at, WINDOW);
  const result = { key, version, packageId: pkg.id, at: pkg.at, expired: now - at >= WINDOW, channels: [] };
  const query = db.prepare(`SELECT count(*) AS total,
    count(CASE WHEN status_code BETWEEN 200 AND 299 AND trim(COALESCE(error_msg,'')) = '' THEN 1 END) AS ok,
    count(CASE WHEN status_code IN (404,410) OR status_code >= 500 OR (status_code BETWEEN 200 AND 299 AND trim(COALESCE(error_msg,'')) <> '') THEN 1 END) AS failed
    FROM channel_request_logs WHERE channel_id=? AND account_id <> 'router-blocked' AND created_at>=? AND created_at<? AND COALESCE(is_test,0)=0`);
  for (const id of new Set(ids)) {
    const before = query.get(id, at - span, at);
    const after = query.get(id, at, at + span);
    const regressed = before.total >= 10 && before.ok / before.total >= 0.8 &&
      after.total >= 10 && after.failed / after.total > 0.5;
    const status = regressed ? 'regression' : !after.total ? 'no-traffic' : after.total < 10 ? 'insufficient'
      : after.ok / after.total >= 0.9 ? 'healthy' : 'degraded';
    result.channels.push({ id, before, after, status });
  }
  result.status = !ids.length ? 'unmapped' : ['regression', 'degraded', 'insufficient', 'no-traffic', 'healthy']
    .find(status => result.channels.some(c => c.status === status));
  return result;
}
