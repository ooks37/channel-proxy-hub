// Old snapshots only have a package name; keep each model/pool separate.
export function quotaWindow(pkg, now = Date.now()) {
  const name = String(pkg?.name || '');
  const match = name.match(/^(.*?)(300\s*分钟窗口|5\s*(?:小时|h)(?:\s*窗口)?|10080\s*分钟窗口|(?:近\s*)?7\s*天(?:窗口)?|每周窗口)(\s*·.*)?$/i);
  if (!match || /\d$/.test(match[1])) return null;
  const minutes = Number(pkg.windowMinutes || (/^(?:300|5)/.test(match[2]) ? 300 : 10080));
  if (![300, 10080].includes(minutes)) return null;
  const total = Number(pkg.total), remain = Number(pkg.remain);
  if (!(total > 0) || !Number.isFinite(total) || pkg.remain == null || !Number.isFinite(remain)) return null;
  const pct = Math.min(100, Math.max(0, Math.round(remain / total * 1000) / 10));
  const raw = Number(pkg.resetAt || pkg.expiryAt || pkg.expiresAt);
  const reset = new Date(raw < 1e11 ? raw * 1000 : raw);
  const known = raw > 0 && Number.isFinite(reset.getTime());
  const stale = known && reset.getTime() <= now;
  const bj = known ? new Date(reset.getTime() + 28800000).toISOString().slice(5, 16).replace('T', ' ') : '';
  return {
    label: `${match[1]}${minutes === 300 ? '5 小时' : '每周'}${match[3] || ''}`,
    value: stale ? '待刷新' : `剩余 ${pct}%`,
    time: !known ? '重置时间未提供' : stale ? '已到重置时间' : `${bj} 重置（北京）`,
  };
}

export function quotaLines(packages) {
  return (Array.isArray(packages) ? packages : []).map(pkg => quotaWindow(pkg)).filter(Boolean)
    .map(w => `${w.label} · ${w.value}\n${w.time}`).join('\n');
}
