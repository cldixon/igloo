/** Rate limits, kept in memory: they protect this process, and reset with it. */
import { isIP } from "node:net";

export type Rate = { max: number; perMs: number };

/** Keys remembered per limiter before the oldest are forgotten. */
const MAX_KEYS = 50_000;

/** A token bucket per key: `max` at once, refilled evenly over `perMs`. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly rate: Rate,
    private readonly now: () => number = Date.now,
  ) {}

  /** Take one. Returns 0 when allowed, or how many seconds to wait. */
  take(key: string): number {
    const now = this.now();
    const { max, perMs } = this.rate;
    const bucket = this.buckets.get(key) ?? { tokens: max, at: now };
    const tokens = Math.min(max, bucket.tokens + ((now - bucket.at) * max) / perMs);
    const allowed = tokens >= 1;
    this.buckets.delete(key);
    this.buckets.set(key, { tokens: allowed ? tokens - 1 : tokens, at: now });
    if (this.buckets.size > MAX_KEYS) this.buckets.delete(this.buckets.keys().next().value!);
    return allowed ? 0 : Math.max(1, Math.ceil(((1 - tokens) * perMs) / max / 1000));
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function createLimiters() {
  return {
    notifyByIp: new RateLimiter({ max: 60, perMs: MINUTE }),
    notifyByRepo: new RateLimiter({ max: 30, perMs: MINUTE }),
    api: new RateLimiter({ max: 240, perMs: MINUTE }),
    mcp: new RateLimiter({ max: 120, perMs: MINUTE }),
    signIn: new RateLimiter({ max: 10, perMs: 10 * MINUTE }),
    report: new RateLimiter({ max: 5, perMs: HOUR }),
  };
}
export type Limiters = ReturnType<typeof createLimiters>;

/** The key for a client address. An IPv6 user has a whole /64, so that is what counts. */
export function clientKey(address: string | null | undefined): string {
  if (!address || !isIP(address)) return "unknown";
  if (isIP(address) === 4) return address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right].slice(0, 4).join(":");
}
