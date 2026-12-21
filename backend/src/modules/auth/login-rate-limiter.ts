import { HttpException, HttpStatus, Injectable } from "@nestjs/common";

type Bucket = { failures: number[]; attempts: number[] };

/**
 * Small in-memory login limiter (one backend process, so no shared store needed).
 *  - per IP + email: 5 failed logins per minute, and 20 attempts of any kind per minute
 *  - per email from any IP: 30 failed logins per 15 minutes (IP rotation)
 * Over a limit the request gets 429 before the password is checked. A successful
 * login clears that IP + email's failures.
 */
@Injectable()
export class LoginRateLimiter {
  static readonly WINDOW_MS = 60_000;
  static readonly MAX_FAILURES = 5;
  static readonly MAX_ATTEMPTS = 20;
  static readonly EMAIL_WINDOW_MS = 15 * 60_000;
  static readonly EMAIL_MAX_FAILURES = 30;

  private readonly byIpEmail = new Map<string, Bucket>();
  private readonly byEmail = new Map<string, number[]>();
  private lastSweep = Date.now();

  private keys(ip: string, email: string) {
    const e = String(email || "").trim().toLowerCase();
    return { pair: `${ip}|${e}`, email: e };
  }

  private recent(list: number[], windowMs: number, now: number) {
    return list.filter((t) => now - t < windowMs);
  }

  private sweep(now: number) {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [k, b] of this.byIpEmail) {
      b.failures = this.recent(b.failures, LoginRateLimiter.WINDOW_MS, now);
      b.attempts = this.recent(b.attempts, LoginRateLimiter.WINDOW_MS, now);
      if (!b.failures.length && !b.attempts.length) this.byIpEmail.delete(k);
    }
    for (const [k, list] of this.byEmail) {
      const kept = this.recent(list, LoginRateLimiter.EMAIL_WINDOW_MS, now);
      if (kept.length) this.byEmail.set(k, kept);
      else this.byEmail.delete(k);
    }
  }

  /** Call before checking the password. Throws 429 when over a limit. */
  check(ip: string, email: string) {
    const now = Date.now();
    this.sweep(now);
    const k = this.keys(ip, email);
    const b = this.byIpEmail.get(k.pair) ?? { failures: [], attempts: [] };
    b.failures = this.recent(b.failures, LoginRateLimiter.WINDOW_MS, now);
    b.attempts = this.recent(b.attempts, LoginRateLimiter.WINDOW_MS, now);
    const emailFailures = this.recent(this.byEmail.get(k.email) ?? [], LoginRateLimiter.EMAIL_WINDOW_MS, now);
    if (
      b.failures.length >= LoginRateLimiter.MAX_FAILURES ||
      b.attempts.length >= LoginRateLimiter.MAX_ATTEMPTS ||
      emailFailures.length >= LoginRateLimiter.EMAIL_MAX_FAILURES
    ) {
      throw new HttpException(
        { statusCode: 429, message: "Too many login attempts. Please wait a minute and try again." },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }
    b.attempts.push(now);
    this.byIpEmail.set(k.pair, b);
  }

  failed(ip: string, email: string) {
    const now = Date.now();
    const k = this.keys(ip, email);
    const b = this.byIpEmail.get(k.pair) ?? { failures: [], attempts: [] };
    b.failures.push(now);
    this.byIpEmail.set(k.pair, b);
    const list = this.byEmail.get(k.email) ?? [];
    list.push(now);
    this.byEmail.set(k.email, list);
  }

  succeeded(ip: string, email: string) {
    const b = this.byIpEmail.get(this.keys(ip, email).pair);
    if (b) b.failures = [];
  }
}
