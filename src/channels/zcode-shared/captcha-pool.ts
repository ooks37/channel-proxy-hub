export interface ZCodeCaptchaToken {
  param: string;
  region: string;
  mintedAt: number;
}

export interface ZCodeCaptchaConfig {
  enabled: boolean;
  prefix: string;
  sceneId: string;
  region: string;
  skipModelRequest: boolean;
}

export type ZCodeRegionBucket = 'cn' | 'intl';

const TOKEN_TTL_MS = 120_000;
const POOL_MAX = 500;

function normalizeBucket(region?: string): ZCodeRegionBucket {
  const r = String(region || '').trim().toLowerCase();
  if (r === 'intl' || r === 'ga' || r === 'sgp' || r === 'global') return 'intl';
  return 'cn';
}

interface BucketState {
  queue: ZCodeCaptchaToken[];
  requiredFlag: boolean;
  lastSyncAt: number | null;
  lastChallengeAt: number | null;
  lastMintAt: number | null;
  minted: number;
  consumed: number;
  rejected: number;
  stale: number;
  cachedConfig: ZCodeCaptchaConfig | null;
}

function createBucket(): BucketState {
  return {
    queue: [],
    requiredFlag: false,
    lastSyncAt: null,
    lastChallengeAt: null,
    lastMintAt: null,
    minted: 0,
    consumed: 0,
    rejected: 0,
    stale: 0,
    cachedConfig: null,
  };
}

class ZCodeCaptchaPool {
  private readonly buckets: Record<ZCodeRegionBucket, BucketState> = {
    cn: createBucket(),
    intl: createBucket(),
  };

  private pruneExpired(b: BucketState, now = Date.now()): void {
    while (b.queue.length > 0 && now - b.queue[0].mintedAt > TOKEN_TTL_MS) {
      b.queue.shift();
      b.stale++;
    }
  }

  isRequired(region: ZCodeRegionBucket = 'cn'): boolean {
    if (['1', 'true', 'yes', 'on'].includes(String(process.env.ZCODE_REQUIRE_CAPTCHA || '').toLowerCase())) {
      return true;
    }
    return this.buckets[region].requiredFlag;
  }

  setRequired(required: boolean, region: ZCodeRegionBucket = 'cn'): void {
    const b = this.buckets[region];
    b.requiredFlag = required;
    b.lastSyncAt = Date.now();
  }

  setConfig(cfg: ZCodeCaptchaConfig, region?: ZCodeRegionBucket): void {
    const bucket = region ?? normalizeBucket(cfg.region);
    const b = this.buckets[bucket];
    b.cachedConfig = cfg;
    b.requiredFlag = cfg.enabled && !cfg.skipModelRequest;
    b.lastSyncAt = Date.now();
  }

  getConfig(region: ZCodeRegionBucket = 'cn'): ZCodeCaptchaConfig | null {
    return this.buckets[region].cachedConfig;
  }

  noteChallenge(region: ZCodeRegionBucket = 'cn'): void {
    const b = this.buckets[region];
    b.rejected++;
    b.lastChallengeAt = Date.now();
    b.requiredFlag = true;
  }

  push(tokens: Array<{ param: string; region?: string; bucket?: ZCodeRegionBucket }>): number {
    const now = Date.now();
    let accepted = 0;
    for (const item of tokens) {
      const param = String(item.param || '').trim();
      if (!param) continue;
      const bucket: ZCodeRegionBucket =
        item.bucket === 'cn' || item.bucket === 'intl' ? item.bucket : normalizeBucket(item.region);
      const b = this.buckets[bucket];
      this.pruneExpired(b, now);
      const defaultRegionCode = bucket === 'intl' ? 'ga' : 'cn';
      const region = String(item.region || b.cachedConfig?.region || defaultRegionCode).trim() || defaultRegionCode;
      if (b.queue.length >= POOL_MAX) {
        b.queue.shift();
      }
      b.queue.push({ param, region, mintedAt: now });
      b.minted++;
      b.lastMintAt = now;
      accepted++;
    }
    return accepted;
  }

  take(region: ZCodeRegionBucket = 'cn'): ZCodeCaptchaToken | null {
    const now = Date.now();
    const b = this.buckets[region];
    this.pruneExpired(b, now);
    const token = b.queue.shift() ?? null;
    if (token) b.consumed++;
    return token;
  }

  getStats(region?: ZCodeRegionBucket): Record<string, any> {
    const now = Date.now();
    this.pruneExpired(this.buckets.cn, now);
    this.pruneExpired(this.buckets.intl, now);
    if (region) {
      const b = this.buckets[region];
      const oldestAgeMs = b.queue.length > 0 ? Math.max(0, now - b.queue[0].mintedAt) : null;
      return {
        region,
        ready: b.queue.length,
        required: this.isRequired(region),
        ttlMs: TOKEN_TTL_MS,
        oldestAgeMs,
        minted: b.minted,
        consumed: b.consumed,
        rejected: b.rejected,
        stale: b.stale,
        lastSyncAt: b.lastSyncAt,
        lastChallengeAt: b.lastChallengeAt,
        lastMintAt: b.lastMintAt,
        config: b.cachedConfig,
      };
    }
    const cn = this.buckets.cn;
    const intl = this.buckets.intl;
    const oldestList = [cn.queue[0]?.mintedAt, intl.queue[0]?.mintedAt].filter(
      (x): x is number => typeof x === 'number'
    );
    return {
      ready: cn.queue.length + intl.queue.length,
      required: this.isRequired('cn') || this.isRequired('intl'),
      ttlMs: TOKEN_TTL_MS,
      oldestAgeMs: oldestList.length ? Math.max(0, now - Math.min(...oldestList)) : null,
      minted: cn.minted + intl.minted,
      consumed: cn.consumed + intl.consumed,
      rejected: cn.rejected + intl.rejected,
      stale: cn.stale + intl.stale,
      lastSyncAt: Math.max(cn.lastSyncAt ?? 0, intl.lastSyncAt ?? 0) || null,
      lastChallengeAt: Math.max(cn.lastChallengeAt ?? 0, intl.lastChallengeAt ?? 0) || null,
      lastMintAt: Math.max(cn.lastMintAt ?? 0, intl.lastMintAt ?? 0) || null,
      config: cn.cachedConfig ?? intl.cachedConfig,
      byRegion: {
        cn: this.getStats('cn'),
        intl: this.getStats('intl'),
      },
    };
  }
}

export const zcodeCaptchaPool = new ZCodeCaptchaPool();
