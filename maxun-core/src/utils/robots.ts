/**
 * robots.txt parsing and matching (RFC 9309), kept free of browser code so it
 * can be unit-tested.
 */

export interface RobotRules {
  disallowedPaths: string[];
  allowedPaths: string[];
  crawlDelay: number | null;
}

export const emptyRobotRules = (): RobotRules => ({ disallowedPaths: [], allowedPaths: [], crawlDelay: null });

/**
 * RFC 9309: a group is one or more consecutive `User-agent` lines followed by
 * its rules. The crawler sends a browser user agent with no product token of
 * its own, so only the `*` groups apply (all of them, merged). Text after `#`
 * is a comment, also inline (`Disallow: /admin # internal`).
 */
export function parseRobotsContent(robotsContent: string): RobotRules {
  const rules = emptyRobotRules();
  let groupApplies = false;
  let inAgentLines = false;

  // A leading UTF-8 BOM is ignored; only the first 500 KiB are parsed (RFC 9309 §2.5).
  const content = robotsContent.replace(/^﻿/, '').slice(0, 500 * 1024);
  for (const rawLine of content.split(/\r?\n|\r/)) {
    const hashIndex = rawLine.indexOf('#');
    const line = (hashIndex === -1 ? rawLine : rawLine.substring(0, hashIndex)).trim();
    if (line === '') continue;

    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;

    const directive = line.substring(0, colonIndex).trim().toLowerCase();
    const value = line.substring(colonIndex + 1).trim();

    if (directive === 'user-agent') {
      if (!inAgentLines) groupApplies = false; // a new group starts
      inAgentLines = true;
      if (value === '*') groupApplies = true;
      continue;
    }
    // Only rule records end the user-agent lines of a group; other records
    // (Sitemap, Host, unknown) neither end nor split a group (RFC 9309 §2.2.4).
    if (directive !== 'allow' && directive !== 'disallow' && directive !== 'crawl-delay') continue;
    inAgentLines = false;
    if (!groupApplies) continue;

    if (directive === 'disallow' && value) {
      rules.disallowedPaths.push(value);
    } else if (directive === 'allow' && value) {
      rules.allowedPaths.push(value);
    } else if (directive === 'crawl-delay' && value) {
      const delay = parseFloat(value);
      if (Number.isFinite(delay) && delay > 0 && Number.isFinite(delay * 1000)) {
        rules.crawlDelay = delay * 1000;
      }
    }
  }

  return rules;
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * Brings a robots.txt rule or a URL path+query to one canonical form
 * (RFC 9309 §2.2.2): raw non-ASCII characters are UTF-8 percent-encoded,
 * escapes of unreserved characters (`%70` → `p`) are decoded and all other
 * escapes are kept, upper-cased (`%2f` → `%2F`), so an encoded `/` never
 * becomes a path separator.
 */
export function normalizeRobotsPath(value: string): string {
  const encoded = value.replace(/[^\x00-\x7F]+/g, (chars) => {
    try {
      return encodeURIComponent(chars);
    } catch {
      return chars; // lone surrogate: left as is
    }
  });
  return encoded.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => {
    const ch = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED.test(ch) ? ch : `%${hex.toUpperCase()}`;
  });
}

/**
 * The URL side of matching: {@link normalizeRobotsPath}, then the characters
 * that are operators in rules (`*`, `$`) are percent-encoded, so a rule's
 * literal `%2A` / `%24` matches them (RFC 9309 §2.2.3) and they never act as
 * operators.
 */
export function normalizeRobotsUrlPath(value: string): string {
  return normalizeRobotsPath(value).replace(/\*/g, '%2A').replace(/\$/g, '%24');
}

/** A rule split at its `*` wildcards, ready for {@link robotsRuleMatches}. */
export interface CompiledRobotsRule {
  /** Literal parts between wildcards (normalized; `$` inside a rule is a literal). */
  segments: string[];
  /** A trailing `$` anchors the match at the end of the path. */
  anchored: boolean;
  /** Length of the normalized rule: its specificity. */
  length: number;
}

export function compileRobotsRule(raw: string): CompiledRobotsRule {
  const normalized = normalizeRobotsPath(raw);
  const anchored = normalized.endsWith('$');
  const body = (anchored ? normalized.slice(0, -1) : normalized).replace(/\$/g, '%24');
  return { segments: body.split('*'), anchored, length: normalized.length };
}

/**
 * Whether a compiled rule matches a path normalized with
 * {@link normalizeRobotsUrlPath}. Rules are prefix matches where `*` matches
 * any run of characters and a trailing `$` anchors the end. The first literal
 * part must be a prefix; every later part is taken at its leftmost position
 * after the previous one (leftmost is always safe for `*`-separated parts), and
 * an anchored last part must end the path. No backtracking: each part is
 * searched once, so the cost stays linear in practice however many `*` a
 * hostile robots.txt uses.
 */
export function robotsRuleMatches(rule: CompiledRobotsRule, path: string): boolean {
  const { segments, anchored } = rule;
  if (segments.length === 1 && segments[0] === '' && !anchored) return false; // empty rule
  const first = segments[0];
  if (!path.startsWith(first)) return false;
  let pos = first.length;
  const last = segments.length - 1;
  if (last === 0) return !anchored || pos === path.length;
  for (let i = 1; i < last; i++) {
    const seg = segments[i];
    if (seg === '') continue;
    const at = path.indexOf(seg, pos);
    if (at === -1) return false;
    pos = at + seg.length;
  }
  const tail = segments[last];
  if (anchored) return path.length - tail.length >= pos && path.endsWith(tail);
  return tail === '' || path.indexOf(tail, pos) !== -1;
}

const compiledCache = new WeakMap<RobotRules, { allow: CompiledRobotsRule[]; disallow: CompiledRobotsRule[] }>();
const compiledRules = (rules: RobotRules) => {
  let compiled = compiledCache.get(rules);
  if (!compiled) {
    compiled = { allow: rules.allowedPaths.map(compileRobotsRule), disallow: rules.disallowedPaths.map(compileRobotsRule) };
    compiledCache.set(rules, compiled);
  }
  return compiled;
};

/**
 * Whether `url` may be crawled under `rules`. Rules match the path plus query
 * (`Disallow: /search?private=1`). The most specific matching rule wins, its
 * specificity being the length of its normalized form (so `/café` and
 * `/caf%C3%A9` rank equally); an Allow wins a tie.
 */
export function isAllowedByRobotsRules(rules: RobotRules, url: string): boolean {
  let path: string;
  try {
    const urlObj = new URL(url);
    path = normalizeRobotsUrlPath(urlObj.pathname + urlObj.search);
  } catch {
    return true;
  }
  const longestMatch = (list: CompiledRobotsRule[]): number => {
    let best = -1;
    for (const rule of list) {
      if (rule.length > best && robotsRuleMatches(rule, path)) best = rule.length;
    }
    return best;
  };
  const { allow, disallow } = compiledRules(rules);
  return longestMatch(disallow) <= longestMatch(allow);
}

/**
 * What a crawler may do on an origin, from how its robots.txt fetch ended
 * (RFC 9309 §2.3.1):
 * - `rules`: the file was retrieved (2xx) and its rules apply;
 * - `unavailable`: 4xx, the crawler may access any resource;
 * - `unreachable`: 5xx, another status or a network/blocked request, so the
 *   crawler must assume complete disallow.
 */
export type RobotsPolicy =
  | { status: 'rules'; rules: RobotRules }
  | { status: 'unavailable' }
  | { status: 'unreachable' };

/** Maps the final HTTP status of a robots.txt fetch (null: no response) to a policy. */
export function robotsPolicyFromResponse(status: number | null, body: string): RobotsPolicy {
  if (status !== null && status >= 200 && status < 300) {
    return { status: 'rules', rules: parseRobotsContent(body) };
  }
  if (status !== null && status >= 400 && status < 500) return { status: 'unavailable' };
  return { status: 'unreachable' };
}

export function isAllowedByRobotsPolicy(policy: RobotsPolicy, url: string): boolean {
  if (policy.status === 'unreachable') return false;
  if (policy.status === 'unavailable') return true;
  return isAllowedByRobotsRules(policy.rules, url);
}

export function robotsPolicyCrawlDelay(policy: RobotsPolicy): number | null {
  return policy.status === 'rules' ? policy.rules.crawlDelay : null;
}
