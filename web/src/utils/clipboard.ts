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
  if (!ts) return { text: '未同步 / 长期', urgent: false, expired: false };
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return { text: '已过期', urgent: true, expired: true };
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return { text: `${mins} 分钟后过期`, urgent: true, expired: false };
  const hrs = Math.ceil(diffMs / 3600_000);
  if (hrs < 24) return { text: `${hrs} 小时后过期`, urgent: true, expired: false };
  const days = Math.ceil(diffMs / 86400_000);
  return { text: `${days} 天后过期`, urgent: days <= 3, expired: false };
}

export interface ChannelBrandStyle {
  icon: string;
  color: string;
  bg: string;
  border: string;
  regionTag: string;
}

export const CHANNEL_BRAND: Record<string, ChannelBrandStyle> = {
  'workbuddy-cn': {
    icon: 'WB',
    color: '#0369A1',
    bg: '#E0F2FE',
    border: '#BAE6FD',
    regionTag: '国内',
  },
  'workbuddy-intl': {
    icon: 'WB',
    color: '#4338CA',
    bg: '#E0E7FF',
    border: '#C7D2FE',
    regionTag: '国际',
  },
  'zcode-cn': {
    icon: 'ZC',
    color: '#047857',
    bg: '#D1FAE5',
    border: '#A7F3D0',
    regionTag: '国内',
  },
  'zcode-intl': {
    icon: 'ZC',
    color: '#0F766E',
    bg: '#CCFBF1',
    border: '#99F6E4',
    regionTag: '国际',
  },
  'autoclaw-cn': {
    icon: 'AC',
    color: '#0891B2',
    bg: '#CFFAFE',
    border: '#A5F3FC',
    regionTag: '国内',
  },
  'autoclaw-intl': {
    icon: 'AC',
    color: '#0284C7',
    bg: '#E0F2FE',
    border: '#7DD3FC',
    regionTag: '国际',
  },
  raccoon: {
    icon: 'RC',
    color: '#C2410C',
    bg: '#FFEDD5',
    border: '#FED7AA',
    regionTag: '国内',
  },
  trae: {
    icon: 'TR',
    color: '#BE123C',
    bg: '#FFE4E6',
    border: '#FECDD3',
    regionTag: 'SOLO',
  },
  'modelscope-cn': {
    icon: 'MS',
    color: '#6D28D9',
    bg: '#EDE9FE',
    border: '#DDD6FE',
    regionTag: '国内',
  },
  'modelscope-intl': {
    icon: 'MS',
    color: '#7E22CE',
    bg: '#F3E8FF',
    border: '#E9D5FF',
    regionTag: '国际',
  },
};

export function getChannelBrand(id: string): ChannelBrandStyle {
  return (
    CHANNEL_BRAND[id] || {
      icon: 'AI',
      color: '#1D4ED8',
      bg: '#DBEAFE',
      border: '#BFDBFE',
      regionTag: '独立',
    }
  );
}
