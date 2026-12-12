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
 * passed since the previous request to that host started. `start` (the call
 * that begins the navigation) runs synchronously at the moment the start is
 * recorded, so nothing can run between the grant and the request, and waiters
 * that resume together after a stall still start one delay apart. The first
 * request to a host is not delayed.
 */
export class HostThrottle {
  private readonly lastStart = new Map<string, number>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /**
   * Waits for the host's turn, records the start and calls `start`. Waits in
   * short steps so an abort ends it early. Resolves `{ started: false }` when
   * aborted (`start` is not called and nothing is recorded), otherwise
   * `{ started: true, value }` with what `start` returned (not awaited).
   */
  async run<T>(
    host: string,
    delayMs: number | null,
    isAborted: () => boolean,
    start: () => T,
    onWait?: (ms: number) => void,
  ): Promise<{ started: true; value: T } | { started: false }> {
    const delay = delayMs && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    let announced = false;
    while (true) {
      if (isAborted()) return { started: false };
      const now = this.now();
      const last = this.lastStart.get(host);
      const earliest = last === undefined || delay === 0 ? now : last + delay;
      if (now >= earliest) {
        this.lastStart.set(host, now);
        return { started: true, value: start() };
      }
      if (!announced && onWait) onWait(earliest - now);
      announced = true;
      await this.sleep(Math.min(250, earliest - now));
    }
  }
}

/**
 * Settles with `promise`, or with `onTimeout()` after `ms` (then `promise` is
 * left to settle on its own; its rejection is swallowed).
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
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
  private readonly tentative = new Map<string, {
    seen: Set<string>;
    alternates: Array<{ variant: string; item: T }>;
    /** Exact variant of the URL currently holding the key, null when the key is open. */
    holder: string | null;
  }>();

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
      if (tentative) this.tentative.set(key, { seen: new Set([variant]), alternates: [], holder: variant });
      return true;
    }
    const entry = this.tentative.get(key);
    if (!entry || entry.seen.has(variant)) return false;
    entry.seen.add(variant);
    if (entry.holder === null) {
      entry.holder = variant;
      return true;
    }
    entry.alternates.push({ variant, item });
    return false;
  }

  /**
   * Gives back a key reserved with {@link admit} that ended up unused (its
   * holder was never crawled). A tentative key forgets its holder's variant,
   * so a later link to it is admitted again, and keeps its queued alternates:
   * the next one becomes the holder and is returned, for the caller to queue;
   * without alternates the key stays open. Any other key is forgotten, so the
   * URL can be discovered again.
   */
  release(key: string): T | undefined {
    const entry = this.tentative.get(key);
    if (!entry) {
      this.keys.delete(key);
      return undefined;
    }
    if (entry.holder !== null) entry.seen.delete(entry.holder);
    return this.nextAlternate(key);
  }

  /** The URL holding `key` was crawled (or must not be retried): drop its alternates. */
  settle(key: string): void {
    this.tentative.delete(key);
  }

  /**
   * The URL holding `key` was refused by robots.txt: returns the next variant
   * to try (it now holds the key), or undefined when none is known yet. A
   * variant discovered later is then queued directly by {@link admit}. The
   * refused variant stays seen, so it is not tried again.
   */
  nextAlternate(key: string): T | undefined {
    const entry = this.tentative.get(key);
    if (!entry) return undefined;
    const next = entry.alternates.shift();
    entry.holder = next ? next.variant : null;
    return next?.item;
  }
}
