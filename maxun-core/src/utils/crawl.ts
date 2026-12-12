/**
 * Scheduling helpers of the crawl action, kept free of browser code so they
 * can be unit-tested.
 */

export interface QueuedUrl {
  url: string;
  depth: number;
}

/**
 * Inserts `item` into a breadth-first queue after every item of the same or a
 * smaller depth, so the queue stays ordered by depth.
 */
export function insertByDepth<T extends QueuedUrl>(queue: T[], item: T): void {
  let i = queue.length;
  while (i > 0 && queue[i - 1].depth > item.depth) i--;
  queue.splice(i, 0, item);
}

/**
 * Spaces requests to one host: a request may start only once `delayMs` has
 * passed since the previous request to that host started. The start is
 * recorded when `acquire` returns, which the caller does right before it
 * navigates, so waiters that resume together after a stall still start one
 * delay apart. The first request to a host is not delayed.
 */
export class HostThrottle {
  private readonly lastStart = new Map<string, number>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /**
   * Waits for the host's turn and records the start. Waits in short steps so an
   * abort ends it early; resolves false when aborted (nothing is recorded then).
   */
  async acquire(
    host: string,
    delayMs: number | null,
    isAborted: () => boolean,
    onWait?: (ms: number) => void,
  ): Promise<boolean> {
    const delay = delayMs && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    let announced = false;
    while (true) {
      if (isAborted()) return false;
      const now = this.now();
      const last = this.lastStart.get(host);
      const earliest = last === undefined || delay === 0 ? now : last + delay;
      if (now >= earliest) {
        this.lastStart.set(host, now);
        return true;
      }
      if (!announced && onWait) onWait(earliest - now);
      announced = true;
      await this.sleep(Math.min(250, earliest - now));
    }
  }
}

/**
 * The crawl's set of seen URL keys (the normalized URL; without the query when
 * query parameters are ignored).
 *
 * A key reserved by a URL whose robots.txt decision is still to come (an
 * origin other than the start page's) is "tentative": other URLs with the same
 * key are kept as alternates instead of being dropped, so if robots.txt
 * refuses the first one the next variant is tried. Once a variant is crawled
 * (or its origin is unreachable) the key is settled and alternates are dropped.
 */
export class UrlReservations<T extends QueuedUrl = QueuedUrl> {
  private readonly keys = new Set<string>();
  private readonly tentative = new Map<string, { seen: Set<string>; alternates: T[]; holderActive: boolean }>();

  get size(): number {
    return this.keys.size;
  }

  /**
   * Records a discovered URL. Returns true when it should be queued now.
   * `variant` identifies the exact URL (e.g. without its fragment).
   */
  admit(key: string, variant: string, item: T, tentative: boolean): boolean {
    if (!this.keys.has(key)) {
      this.keys.add(key);
      if (tentative) this.tentative.set(key, { seen: new Set([variant]), alternates: [], holderActive: true });
      return true;
    }
    const entry = this.tentative.get(key);
    if (!entry || entry.seen.has(variant)) return false;
    entry.seen.add(variant);
    if (!entry.holderActive) {
      entry.holderActive = true;
      return true;
    }
    entry.alternates.push(item);
    return false;
  }

  /** The URL holding `key` was crawled (or must not be retried): drop its alternates. */
  settle(key: string): void {
    this.tentative.delete(key);
  }

  /**
   * The URL holding `key` was refused by robots.txt: returns the next variant
   * to try (it now holds the key), or undefined when none is known yet. A
   * variant discovered later is then queued directly by {@link admit}.
   */
  nextAlternate(key: string): T | undefined {
    const entry = this.tentative.get(key);
    if (!entry) return undefined;
    const next = entry.alternates.shift();
    entry.holderActive = next !== undefined;
    return next;
  }
}
