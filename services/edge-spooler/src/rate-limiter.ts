interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Lightweight bounded in-memory token bucket rate limiter (per-IP + global).
 * Keeps memory bounded by evicting stale IP buckets periodically.
 */
export class IngestRateLimiter {
  private readonly perIpRpm: number;
  private readonly globalRpm: number;
  private readonly ipBuckets = new Map<string, Bucket>();
  private globalBucket: Bucket;
  private readonly maxTrackedIps = 4096;

  constructor(perIpRpm: number, globalRpm: number, nowMs = Date.now()) {
    this.perIpRpm = Math.max(1, perIpRpm);
    this.globalRpm = Math.max(1, globalRpm);
    this.globalBucket = { tokens: this.globalRpm, lastRefillMs: nowMs };
  }

  check(ip: string, nowMs = Date.now()): RateLimitDecision {
    this.refill(this.globalBucket, this.globalRpm, nowMs);
    if (this.globalBucket.tokens < 1) {
      const waitMs = ((1 - this.globalBucket.tokens) / this.globalRpm) * 60_000;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }

    if (this.ipBuckets.size >= this.maxTrackedIps && !this.ipBuckets.has(ip)) {
      this.evictStale(nowMs);
    }

    let bucket = this.ipBuckets.get(ip);
    if (!bucket) {
      bucket = { tokens: this.perIpRpm, lastRefillMs: nowMs };
      this.ipBuckets.set(ip, bucket);
    } else {
      this.refill(bucket, this.perIpRpm, nowMs);
    }

    if (bucket.tokens < 1) {
      const waitMs = ((1 - bucket.tokens) / this.perIpRpm) * 60_000;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }

    this.globalBucket.tokens -= 1;
    bucket.tokens -= 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private refill(bucket: Bucket, rpm: number, nowMs: number): void {
    const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
    if (elapsedMs === 0) return;
    const added = (elapsedMs / 60_000) * rpm;
    bucket.tokens = Math.min(rpm, bucket.tokens + added);
    bucket.lastRefillMs = nowMs;
  }

  private evictStale(nowMs: number): void {
    const cutoff = nowMs - 120_000;
    for (const [key, bucket] of this.ipBuckets.entries()) {
      if (bucket.lastRefillMs < cutoff) {
        this.ipBuckets.delete(key);
      }
    }
    // If still full, drop oldest inserted entries
    while (this.ipBuckets.size >= this.maxTrackedIps) {
      const firstKey = this.ipBuckets.keys().next().value;
      if (firstKey === undefined) break;
      this.ipBuckets.delete(firstKey);
    }
  }
}
