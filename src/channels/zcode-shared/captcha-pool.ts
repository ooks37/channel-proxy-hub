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

const TOKEN_TTL_MS = 120_000;
const POOL_MAX = 500;

class ZCodeCaptchaPool {
  private readonly queue: ZCodeCaptchaToken[] = [];
  private requiredFlag = false;
  private lastSyncAt: number | null = null;
  private lastChallengeAt: number | null = null;
  private lastMintAt: number | null = null;
  private minted = 0;
  private consumed = 0;
  private rejected = 0;
  private stale = 0;
  private cachedConfig: ZCodeCaptchaConfig | null = null;

  private pruneExpired(now = Date.now()): void {
    while (this.queue.length > 0 && now - this.queue[0].mintedAt > TOKEN_TTL_MS) {
      this.queue.shift();
      this.stale++;
    }
  }

  isRequired(): boolean {
    if (['1', 'true', 'yes', 'on'].includes(String(process.env.ZCODE_REQUIRE_CAPTCHA || '').toLowerCase())) {
      return true;
    }
    return this.requiredFlag;
  }

  setRequired(required: boolean): void {
    this.requiredFlag = required;
    this.lastSyncAt = Date.now();
  }

  setConfig(cfg: ZCodeCaptchaConfig): void {
    this.cachedConfig = cfg;
    this.requiredFlag = cfg.enabled && !cfg.skipModelRequest;
    this.lastSyncAt = Date.now();
  }

  getConfig(): ZCodeCaptchaConfig | null {
    return this.cachedConfig;
  }

  noteChallenge(): void {
    this.rejected++;
    this.lastChallengeAt = Date.now();
    this.requiredFlag = true;
  }

  push(tokens: Array<{ param: string; region?: string }>): number {
    const now = Date.now();
    this.pruneExpired(now);
    let accepted = 0;
    for (const item of tokens) {
      const param = String(item.param || '').trim();
      if (!param) continue;
      const region = String(item.region || this.cachedConfig?.region || 'cn').trim() || 'cn';
      if (this.queue.length >= POOL_MAX) {
        this.queue.shift();
      }
      this.queue.push({ param, region, mintedAt: now });
      this.minted++;
      this.lastMintAt = now;
      accepted++;
    }
    return accepted;
  }

  take(): ZCodeCaptchaToken | null {
    const now = Date.now();
    this.pruneExpired(now);
    const token = this.queue.shift() ?? null;
    if (token) this.consumed++;
    return token;
  }

  getStats() {
    const now = Date.now();
    this.pruneExpired(now);
    const oldestAgeMs = this.queue.length > 0 ? Math.max(0, now - this.queue[0].mintedAt) : null;
    return {
      ready: this.queue.length,
      required: this.isRequired(),
      ttlMs: TOKEN_TTL_MS,
      oldestAgeMs,
      minted: this.minted,
      consumed: this.consumed,
      rejected: this.rejected,
      stale: this.stale,
      lastSyncAt: this.lastSyncAt,
      lastChallengeAt: this.lastChallengeAt,
      lastMintAt: this.lastMintAt,
      config: this.cachedConfig,
    };
  }
}

export const zcodeCaptchaPool = new ZCodeCaptchaPool();
