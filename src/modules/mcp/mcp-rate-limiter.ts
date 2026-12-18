/**
 * Fixed-window counter per customer. AI platforms call from shared egress addresses, so the
 * per-IP limit cannot tell customers apart; this caps each signed-in customer instead.
 * In-memory: the API runs as one instance. Move to Postgres/Redis if it is ever scaled out.
 */
export class McpUserRateLimiter {
  private readonly windows = new Map<string, { startedAt: number; count: number }>();

  constructor(
    private readonly limitPerMinute: () => number,
    private readonly now: () => number = Date.now
  ) {}

  /** Records one request; returns seconds to wait when over the limit, otherwise 0. */
  hit(userId: string): number {
    const now = this.now();
    if (this.windows.size > 10_000) this.prune(now);
    const window = this.windows.get(userId);
    if (window === undefined || now - window.startedAt >= 60_000) {
      this.windows.set(userId, { startedAt: now, count: 1 });
      return 0;
    }
    window.count += 1;
    if (window.count <= this.limitPerMinute()) return 0;
    return Math.max(1, Math.ceil((window.startedAt + 60_000 - now) / 1000));
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.startedAt >= 60_000) this.windows.delete(key);
    }
  }
}
