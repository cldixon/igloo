/** What one caller may ask of the site. Kept in memory: the limits protect this process. */
import { RateLimiter } from "@igloo/platform";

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
