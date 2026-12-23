/**
 * The one-time code that claims a fresh instance. IGLOO_SETUP_CODE, or one made
 * at start and printed once in the log. It lives in memory only: restarting an
 * unclaimed instance prints a new one, so a lost log never locks anyone out.
 */
import { generateToken } from "@igloo/platform";
import { createHash, timingSafeEqual } from "node:crypto";

const MAX_ATTEMPTS = 10;
const WINDOW_MS = 10 * 60_000;

export class SetupCode {
  private readonly digest: Buffer;
  private failures: number[] = [];
  /** Set when the code was made here, so it can be printed. */
  readonly generated?: string;

  constructor(configured?: string) {
    if (!configured) this.generated = generateToken(12);
    this.digest = sha256(configured ?? this.generated!);
  }

  /** `"limited"` after too many wrong codes; the limit lifts by itself. */
  check(attempt: string): boolean | "limited" {
    const since = Date.now() - WINDOW_MS;
    this.failures = this.failures.filter((at) => at > since);
    if (this.failures.length >= MAX_ATTEMPTS) return "limited";
    // Hashing first makes both sides one length, so the comparison takes one time.
    if (timingSafeEqual(this.digest, sha256(attempt.trim()))) return true;
    this.failures.push(Date.now());
    return false;
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();
