export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function formatNumber(n: number | null | undefined): string {
  if (n == null || Number.isNaN(Number(n))) return '—';
  const num = Number(n);
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
  return num.toLocaleString();
}

export function formatExpiryCountdown(ts: number | null | undefined): {
  text: string;
  urgent: boolean;
  expired: boolean;
} {
  if (!ts) return { text: '无期限 / 未同步', urgent: false, expired: false };
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return { text: '已过期', urgent: true, expired: true };
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return { text: `${mins} 分钟后过期`, urgent: true, expired: false };
  const hrs = Math.ceil(diffMs / 3600_000);
  if (hrs < 24) return { text: `${hrs} 小时后过期`, urgent: true, expired: false };
  const days = Math.ceil(diffMs / 86400_000);
  return { text: `${days} 天后过期`, urgent: days <= 3, expired: false };
}

export const CHANNEL_BRAND: Record<
  string,
  { icon: string; color: string; bg: string; regionTag: string }
> = {
  'workbuddy-cn': { icon: 'WB', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)', regionTag: '国内' },
  'workbuddy-intl': { icon: 'WB', color: '#818cf8', bg: 'rgba(129,140,248,0.16)', regionTag: '国际' },
  'zcode-cn': { icon: 'ZC', color: '#34d399', bg: 'rgba(52,211,153,0.16)', regionTag: '国内' },
  'zcode-intl': { icon: 'ZC', color: '#2dd4bf', bg: 'rgba(45,212,191,0.16)', regionTag: '国际' },
  raccoon: { icon: '🦝', color: '#fb923c', bg: 'rgba(251,146,60,0.16)', regionTag: '国内' },
  trae: { icon: 'TR', color: '#f472b6', bg: 'rgba(244,114,182,0.16)', regionTag: 'SOLO' },
  'modelscope-cn': { icon: 'MS', color: '#a78bfa', bg: 'rgba(167,139,250,0.16)', regionTag: '国内' },
  'modelscope-intl': { icon: 'MS', color: '#c084fc', bg: 'rgba(192,132,252,0.16)', regionTag: '国际' },
};
